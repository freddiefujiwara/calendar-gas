// Pure calendar digest projection, schedule RSS serialization and
// statusboard summary projection.

export function summarizeEvents_(events, eveningStart) {
  let nightPlanEnd = null;
  let lastWorkEventEnd = null;
  for (const ev of events) {
    if (ev.allDay || ev.declined || ev.excluded) continue;
    if (ev.start >= eveningStart) {
      if (!nightPlanEnd || ev.end > nightPlanEnd) nightPlanEnd = ev.end;
    } else {
      if (!lastWorkEventEnd || ev.end > lastWorkEventEnd) lastWorkEventEnd = ev.end;
    }
  }
  return {
    hasNightPlan: !!nightPlanEnd,
    nightPlanEnd: nightPlanEnd ? nightPlanEnd.toISOString() : null,
    lastWorkEventEnd: lastWorkEventEnd ? lastWorkEventEnd.toISOString() : null,
  };
}

const RSS_CHANNEL_ = {
  title: 'calendar-gas schedule',
  link: 'https://calendar.google.com/',
  description: 'Events from today through the next 7 days (Asia/Tokyo).',
};

// Calendar descriptions can carry HTML markup; the feed is read as
// plain text, so reduce the description to text: line breaks from
// <br> and paragraph ends, every other tag dropped.
function plainText_(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildRss_(items) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '<channel>',
    '<title>' + escapeXml_(RSS_CHANNEL_.title) + '</title>',
    '<link>' + escapeXml_(RSS_CHANNEL_.link) + '</link>',
    '<description>' + escapeXml_(RSS_CHANNEL_.description) + '</description>',
  ];
  for (const ev of items) {
    // The guid pairs the event id with its start, so a recurring
    // event's instances stay distinct and the same instance can
    // never reappear as a new article across fetches.
    const guid = `${ev.id}@${ev.start.toISOString()}`;
    lines.push(
      '<item>',
      '<title>' + escapeXml_(ev.title || '(no title)') + '</title>',
      '<link>' + escapeXml_(RSS_CHANNEL_.link) + '</link>',
      '<guid isPermaLink="false">' + escapeXml_(guid) + '</guid>',
      '<pubDate>' + ev.start.toUTCString() + '</pubDate>',
      '<description>' + escapeXml_(describeFeedEvent_(ev)) + '</description>',
      '</item>'
    );
  }
  lines.push('</channel>', '</rss>');
  return lines.join('\n');
}

const JST_WEEKDAYS_ = ['日', '月', '火', '水', '木', '金', '土'];

// JST wall-clock parts of a Date (UTC+9 shift, then UTC getters),
// so labels are right in any runtime timezone.
function jstParts_(date) {
  const t = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
    weekday: JST_WEEKDAYS_[t.getUTCDay()],
    hhmm: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
    dateKey: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
  };
}

function describeFeedEvent_(ev) {
  const s = jstParts_(ev.start);
  const head = `${s.month}月${s.day}日（${s.weekday}）`;
  let when;
  if (ev.allDay) {
    // All-day end times are exclusive: the last day is end - 1 day.
    const last = jstParts_(new Date(ev.end.getTime() - 24 * 60 * 60 * 1000));
    when = last.dateKey === s.dateKey
      ? `${head} 終日`
      : `${head}–${last.month}月${last.day}日（${last.weekday}） 終日`;
  } else {
    const e = jstParts_(ev.end);
    when = e.dateKey === s.dateKey
      ? `${head} ${s.hhmm}–${e.hhmm}`
      : `${head} ${s.hhmm} – ${e.month}月${e.day}日（${e.weekday}） ${e.hhmm}`;
  }
  const headLine = when + ' / ' + ev.source + (ev.location ? ' @ ' + ev.location : '');
  const body = ev.description ? plainText_(ev.description) : '';
  return body ? headLine + '\n' + body : headLine;
}

function escapeXml_(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}


// --- Statusboard summary ---
// At most this many events per day (today / tomorrow), and at
// most this many upcoming events in total, are returned.
const STATUSBOARD_DAY_LIMIT_ = 50;
const STATUSBOARD_UPCOMING_LIMIT_ = 50;

// ISO 8601 in Asia/Tokyo (UTC+9 year-round, no DST), second precision:
// "2030-01-01T09:00:00+09:00".
export function formatJstIso_(date) {
  const t = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`
    + `T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}+09:00`;
}

// Projects normalized events ({start, title, allDay, declined,
// excluded}) into the statusboard summary:
//   today:    kept events starting in [todayStart, tomorrowStart),
//             earliest first (including ones already past; the
//             widget filters to upcoming ones at display time).
//   tomorrow: kept events starting in [tomorrowStart, tomorrowEnd),
//             earliest first.
//   upcoming: kept events starting at or after `now` and before
//             `windowEnd`, earliest first. This is what the widget
//             draws, so future days beyond tomorrow still fill its
//             event lines (owner's request 2026-12-20).
//   next:     the earliest kept event starting after `now` and before
//             `windowEnd`, or null. An event already under way is not
//             "next". Kept for compatibility.
// All-day, declined and excluded events never appear (the response
// shape has no all-day flag, so an all-day event would read as a
// midnight appointment). Titles are carried here on purpose: this
// projection only ever runs behind the statusboard token check.
export function buildStatusboardSummary_(events, now, todayStart, tomorrowStart, tomorrowEnd, windowEnd) {
  const kept = events
    .filter((ev) => !ev.allDay && !ev.declined && !ev.excluded)
    .sort((a, b) => (a.start - b.start) || String(a.title).localeCompare(String(b.title)));
  const present = (ev) => ({ start: formatJstIso_(ev.start), title: ev.title || '(no title)' });
  const next = kept.find((ev) => ev.start > now && ev.start < windowEnd) || null;
  const inWindow = (from, to) => kept
    .filter((ev) => ev.start >= from && ev.start < to)
    .slice(0, STATUSBOARD_DAY_LIMIT_)
    .map(present);
  return {
    today: inWindow(todayStart, tomorrowStart),
    tomorrow: inWindow(tomorrowStart, tomorrowEnd),
    upcoming: kept
      .filter((ev) => ev.start >= now && ev.start < windowEnd)
      .slice(0, STATUSBOARD_UPCOMING_LIMIT_)
      .map(present),
    next: next ? present(next) : null,
    asOf: formatJstIso_(now),
  };
}
