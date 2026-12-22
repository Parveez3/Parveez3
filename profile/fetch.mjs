import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const CONFIG_PATH = join(__dirname, 'config.json');
const OUTPUT_PATH = join(__dirname, 'data', 'github.json');

const token = process.env.GITHUB_TOKEN?.trim();
if (!token) {
  console.log('No GITHUB_TOKEN found; skipping GitHub fetch and keeping existing/sample data.');
  process.exit(0);
}

const config = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
const username = config.github?.username;
if (!username) {
  console.error('Missing github.username in profile/config.json');
  process.exit(1);
}

const PROFILE_QUERY = `
  query ($login: String!, $after: String) {
    user(login: $login) {
      login
      followers {
        totalCount
      }
      pullRequests {
        totalCount
      }
      issues {
        totalCount
      }
      contributionsCollection {
        totalCommitContributions
        totalPullRequestContributions
        totalIssueContributions
        totalRepositoryContributions
        restrictedContributionsCount
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              date
              contributionCount
              contributionLevel
            }
          }
        }
      }
      repositories(
        first: 100
        after: $after
        ownerAffiliations: OWNER
        privacy: PUBLIC
        isFork: false
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          name
          stargazerCount
          languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
            edges {
              size
              node {
                name
                color
              }
            }
          }
        }
      }
    }
  }
`;

async function graphql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': `${username}-profile-cards`,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub GraphQL HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join('; ')}`);
  }
  return json.data;
}

try {
  let cursor = null;
  let userMeta = null;
  let repoCount = 0;
  let stars = 0;
  const languageTotals = new Map();

  while (true) {
    const data = await graphql(PROFILE_QUERY, { login: username, after: cursor });
    const user = data?.user;
    if (!user) {
      throw new Error(`GitHub user "${username}" not found.`);
    }

    if (!userMeta) {
      userMeta = {
        login: user.login,
        followers: user.followers.totalCount,
        pullRequestsAllTime: user.pullRequests.totalCount,
        issuesAllTime: user.issues.totalCount,
        contributions: user.contributionsCollection,
      };
      repoCount = user.repositories.totalCount;
    }

    for (const repo of user.repositories.nodes) {
      stars += repo.stargazerCount ?? 0;
      for (const edge of repo.languages?.edges ?? []) {
        const name = edge.node?.name;
        if (!name) continue;
        const prev = languageTotals.get(name) ?? { name, size: 0, color: edge.node.color || null };
        prev.size += edge.size ?? 0;
        if (!prev.color && edge.node.color) prev.color = edge.node.color;
        languageTotals.set(name, prev);
      }
    }

    if (!user.repositories.pageInfo.hasNextPage) break;
    cursor = user.repositories.pageInfo.endCursor;
  }

  const calendar = userMeta.contributions.contributionCalendar;
  const weeks = calendar.weeks.map((w) =>
    w.contributionDays.map((d) => ({
      date: d.date,
      count: d.contributionCount,
      level: levelToNumber(d.contributionLevel),
    }))
  );

  const totalBytes = [...languageTotals.values()].reduce((sum, l) => sum + l.size, 0);
  const languages = [...languageTotals.values()]
    .sort((a, b) => b.size - a.size)
    .map((l) => ({
      name: l.name,
      bytes: l.size,
      percent: totalBytes > 0 ? Number(((l.size / totalBytes) * 100).toFixed(2)) : 0,
      color: l.color,
    }));

  const payload = {
    fetchedAt: new Date().toISOString(),
    source: 'github-graphql',
    username: userMeta.login,
    isSample: false,
    stats: {
      commits:
        (userMeta.contributions.totalCommitContributions ?? 0) +
        (userMeta.contributions.restrictedContributionsCount ?? 0),
      pullRequests: Math.max(
        userMeta.contributions.totalPullRequestContributions ?? 0,
        userMeta.pullRequestsAllTime ?? 0
      ),
      issues: Math.max(
        userMeta.contributions.totalIssueContributions ?? 0,
        userMeta.issuesAllTime ?? 0
      ),
      stars,
      repos: repoCount,
      followers: userMeta.followers,
    },
    calendar: {
      totalContributions: calendar.totalContributions,
      weeks,
    },
    languages,
  };

  await mkdir(dirname(OUTPUT_PATH), { recursive: true });
  await writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Saved GitHub data for ${username} to ${OUTPUT_PATH.replace(ROOT + '\\', '').replace(ROOT + '/', '')}`);
  console.log(
    `Stats: ${payload.stats.commits} commits, ${payload.stats.pullRequests} PRs, ${payload.stats.issues} issues, ${payload.stats.stars} stars, ${payload.stats.repos} repos, ${payload.stats.followers} followers`
  );
  console.log(`Calendar: ${payload.calendar.totalContributions} contributions across ${weeks.length} weeks`);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

function levelToNumber(level) {
  switch (level) {
    case 'FIRST_QUARTILE':
      return 1;
    case 'SECOND_QUARTILE':
      return 2;
    case 'THIRD_QUARTILE':
      return 3;
    case 'FOURTH_QUARTILE':
      return 4;
    default:
      return 0;
  }
}
