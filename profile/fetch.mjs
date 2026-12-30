// Reads public GitHub data and saves it to profile/data/github.json.
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const here = (p) => new URL(p, import.meta.url);
const config = JSON.parse(await readFile(here('config.json'), 'utf8'));
const token = process.env.GITHUB_TOKEN;

if (!token) {
  console.log('No GITHUB_TOKEN set, so nothing was fetched. Cards will use sample data.');
  process.exit(0);
}

async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

const login = config.username;
const { user } = await gql(
  `query($login: String!) {
    user(login: $login) {
      followers { totalCount }
      pullRequests { totalCount }
      issues { totalCount }
      contributionsCollection {
        contributionYears
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount contributionLevel weekday } }
        }
      }
    }
  }`,
  { login },
);
if (!user) throw new Error(`No GitHub user called ${login}`);

// Commits over every year on GitHub (the API only answers one year at a time).
const years = user.contributionsCollection.contributionYears;
let commits = 0;
if (years.length) {
  const parts = years.map(
    (y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") { totalCommitContributions }`,
  );
  const data = await gql(`query($login: String!) { user(login: $login) { ${parts.join('\n')} } }`, { login });
  commits = Object.values(data.user).reduce((sum, y) => sum + y.totalCommitContributions, 0);
}

// Public repos that are not forks.
const repos = [];
let after = null;
do {
  const data = await gql(
    `query($login: String!, $after: String) {
      user(login: $login) {
        repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name
            stargazerCount
            languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
          }
        }
      }
    }`,
    { login, after },
  );
  const page = data.user.repositories;
  repos.push(...page.nodes);
  after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
} while (after);

const languages = {};
for (const repo of repos) {
  if (config.ignoreReposForLanguages.includes(repo.name)) continue;
  for (const { size, node } of repo.languages.edges) languages[node.name] = (languages[node.name] ?? 0) + size;
}

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };
const calendar = user.contributionsCollection.contributionCalendar;
const out = {
  stats: {
    commits,
    prs: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    stars: repos.reduce((sum, r) => sum + r.stargazerCount, 0),
    repos: repos.length,
    followers: user.followers.totalCount,
  },
  languages,
  total: calendar.totalContributions,
  days: calendar.weeks.flatMap((week, w) =>
    week.contributionDays.map((d) => ({
      date: d.date, week: w, weekday: d.weekday, count: d.contributionCount, level: LEVELS[d.contributionLevel] ?? 0,
    })),
  ),
};
await mkdir(here('data/'), { recursive: true });
await writeFile(here('data/github.json'), JSON.stringify(out, null, 2));
console.log(`Saved data for ${login}: ${commits} commits, ${repos.length} repos, ${out.total} contributions this year.`);
