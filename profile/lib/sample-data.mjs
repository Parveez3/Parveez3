// Deterministic PRNG for reproducible sample data & decorative patterns
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

export function buildSampleData(username = 'Parveez3') {
  const rng = mulberry32(20260401);
  const end = new Date('2026-12-22T00:00:00Z');
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 364);
  // Align start to Sunday so columns match GitHub's contribution graph
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());

  const weeks = [];
  let cursor = new Date(start);
  let total = 0;

  // Create a clear 28-day longest streak ending 2026-10-18 and a 9-day current streak
  const longestStart = new Date('2026-09-21T00:00:00Z');
  const longestEnd = new Date('2026-10-18T00:00:00Z');
  const currentStart = new Date('2026-12-14T00:00:00Z');

  while (cursor <= end) {
    const week = [];
    for (let dow = 0; dow < 7; dow++) {
      if (cursor > end) break;
      const inLongest = cursor >= longestStart && cursor <= longestEnd;
      const inCurrent = cursor >= currentStart && cursor <= end;
      let count = 0;
      const r = rng();
      if (inLongest || inCurrent) {
        count = 2 + Math.floor(rng() * 11);
      } else if (r > 0.34) {
        count = 1 + Math.floor(Math.pow(rng(), 1.8) * 14);
      }
      total += count;
      week.push({
        date: isoDate(cursor),
        count,
        level: count === 0 ? 0 : count <= 2 ? 1 : count <= 5 ? 2 : count <= 9 ? 3 : 4,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    if (week.length) weeks.push(week);
  }

  return {
    fetchedAt: null,
    source: 'sample',
    username,
    isSample: true,
    stats: {
      commits: 642,
      pullRequests: 38,
      issues: 24,
      stars: 19,
      repos: 12,
      followers: 28,
    },
    calendar: {
      totalContributions: total,
      weeks,
    },
    languages: [
      { name: 'Python', bytes: 38000, percent: 38, color: '#3572A5' },
      { name: 'TypeScript', bytes: 27000, percent: 27, color: '#3178C6' },
      { name: 'JavaScript', bytes: 18000, percent: 18, color: '#F1E05A' },
      { name: 'HTML', bytes: 11000, percent: 11, color: '#E34F26' },
      { name: 'CSS', bytes: 6000, percent: 6, color: '#663399' },
    ],
  };
}

/**
 * Computes total, current streak, and longest streak from calendar.weeks.
 */
export function computeStreaks(calendar) {
  const days = [];
  for (const week of calendar?.weeks ?? []) {
    for (const day of week) {
      days.push(day);
    }
  }
  days.sort((a, b) => a.date.localeCompare(b.date));

  let longest = { count: 0, start: null, end: null, dates: [] };
  let run = { count: 0, start: null, end: null, dates: [] };

  for (const d of days) {
    if ((d.count ?? 0) > 0) {
      if (run.count === 0) {
        run = { count: 1, start: d.date, end: d.date, dates: [d.date] };
      } else {
        run.count += 1;
        run.end = d.date;
        run.dates.push(d.date);
      }
      if (run.count > longest.count) {
        longest = {
          count: run.count,
          start: run.start,
          end: run.end,
          dates: [...run.dates],
        };
      }
    } else {
      run = { count: 0, start: null, end: null, dates: [] };
    }
  }

  // Current streak: walk backwards from the end, allowing today to still be 0
  let current = { count: 0, start: null, end: null };
  let idx = days.length - 1;
  if (idx >= 0 && (days[idx].count ?? 0) === 0) {
    idx -= 1;
  }
  while (idx >= 0 && (days[idx].count ?? 0) > 0) {
    if (current.count === 0) current.end = days[idx].date;
    current.start = days[idx].date;
    current.count += 1;
    idx -= 1;
  }

  const totalContributions =
    typeof calendar?.totalContributions === 'number'
      ? calendar.totalContributions
      : days.reduce((s, d) => s + (d.count ?? 0), 0);

  return {
    totalContributions,
    currentStreak: current,
    longestStreak: {
      count: longest.count,
      start: longest.start,
      end: longest.end,
    },
    longestStreakDates: longest.dates,
  };
}
