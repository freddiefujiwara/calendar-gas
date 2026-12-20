import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// All fixtures are dummy data: fake calendar ids, generic titles and a
// made-up exclude word. Never copy real calendar content into tests.

let props;
let calendars;

function makeEvent({ id = 'dummy-id', title = 'Event', start, end, allDay = false, status = 'YES', location = '', description = '' }) {
  return {
    getId: () => id,
    getTitle: () => title,
    getStartTime: () => new Date(start),
    getEndTime: () => new Date(end),
    isAllDayEvent: () => allDay,
    getMyStatus: () => status,
    getLocation: () => location,
    getDescription: () => description,
  };
}

global.ContentService = {
  createTextOutput: vi.fn((text) => ({ text, setMimeType: vi.fn() })),
  MimeType: { JSON: 'application/json', XML: 'text/xml' },
};

global.PropertiesService = {
  getScriptProperties: () => ({
    getProperty: (key) => props[key] ?? null,
    setProperty: (key, value) => { props[key] = value; },
  }),
};

global.Utilities = {
  formatDate: vi.fn(() => '2026-11-24'),
  getUuid: vi.fn(() => 'dummy-uuid-'),
};

global.CalendarApp = {
  GuestStatus: { NO: 'NO', YES: 'YES' },
  getCalendarById: vi.fn((id) => calendars[id] ?? null),
};

function callGet(params) {
  Code.doGet({ parameter: params });
  const calls = global.ContentService.createTextOutput.mock.calls;
  return JSON.parse(calls[calls.length - 1][0]);
}

function callGetRaw(params) {
  Code.doGet({ parameter: params });
  const calls = global.ContentService.createTextOutput.mock.calls;
  return calls[calls.length - 1][0];
}

const DAY = '2026-11-24';
const at = (hhmm) => `${DAY}T${hhmm}:00+09:00`;

beforeEach(() => {
  props = {
    API_TOKEN: 'test-token',
    RSS_TOKEN: 'test-rss-token',
    STATUSBOARD_TOKEN: 'test-statusboard-token',
    MAIN_CALENDAR_ID: 'dummy-main@example.com',
    FAMILY_CALENDAR_ID: 'dummy-family@example.com',
    EXCLUDE_WORDS: 'NGWORD',
  };
  calendars = {
    'dummy-main@example.com': { getEvents: () => [] },
    'dummy-family@example.com': { getEvents: () => [] },
  };
  vi.clearAllMocks();
});

describe('doGet authorization and config', () => {
  it('rejects a missing or wrong token', () => {
    expect(callGet({}).ok).toBe(false);
    expect(callGet({ token: 'wrong' }).ok).toBe(false);
  });

  it('rejects an invalid date', () => {
    expect(callGet({ token: 'test-token', date: '24/11/2026' }).error).toBe('Invalid date.');
  });

  it('reports not configured when calendar ids are unset', () => {
    delete props.MAIN_CALENDAR_ID;
    expect(callGet({ token: 'test-token', date: DAY }).error).toBe('Not configured.');
  });
});

describe('evening summary', () => {
  it('returns no plans for an empty day', () => {
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res).toEqual({
      ok: true, date: DAY,
      hasNightPlan: false, nightPlanEnd: null, lastWorkEventEnd: null,
    });
  });

  it('detects an evening plan on the main calendar', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({ title: 'Dinner', start: at('19:00'), end: at('21:30') })],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(true);
    expect(res.nightPlanEnd).toBe(new Date(at('21:30')).toISOString());
  });

  it('uses the latest end when several evening plans exist', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'A', start: at('18:00'), end: at('19:00') }),
        makeEvent({ title: 'B', start: at('20:00'), end: at('22:00') }),
      ],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.nightPlanEnd).toBe(new Date(at('22:00')).toISOString());
  });

  it('ignores family events whose title contains an exclude word', () => {
    calendars['dummy-family@example.com'] = {
      getEvents: () => [makeEvent({ title: 'NGWORD event', start: at('19:00'), end: at('20:00') })],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(false);
  });

  it('counts family events without an exclude word', () => {
    calendars['dummy-family@example.com'] = {
      getEvents: () => [makeEvent({ title: 'Family dinner', start: at('19:00'), end: at('20:00') })],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(true);
  });

  it('ignores all-day and declined events', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Holiday', start: at('00:00'), end: at('23:59'), allDay: true }),
        makeEvent({ title: 'Declined', start: at('19:00'), end: at('20:00'), status: 'NO' }),
      ],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(false);
    expect(res.lastWorkEventEnd).toBe(null);
  });

  it('treats a late-running daytime meeting as work, not a night plan', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({ title: 'Meeting', start: at('16:00'), end: at('18:30') })],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(false);
    expect(res.lastWorkEventEnd).toBe(new Date(at('18:30')).toISOString());
  });

  it('respects a custom evening start hour', () => {
    props.EVENING_START_HOUR = '18';
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({ title: 'Early dinner', start: at('17:30'), end: at('19:00') })],
    };
    const res = callGet({ token: 'test-token', date: DAY });
    expect(res.hasNightPlan).toBe(false);
    expect(res.lastWorkEventEnd).toBe(new Date(at('19:00')).toISOString());
  });
});

describe('schedule RSS', () => {
  // Utilities.formatDate is mocked, so "today" is always 2026-11-24
  // in these tests; the feed window is 2026-11-24 .. 2026-12-01 (JST).
  const rss = (token = 'test-rss-token') => callGetRaw({ action: 'rss', token });

  it('refuses when RSS_TOKEN is unset or the token mismatches', () => {
    delete props.RSS_TOKEN;
    expect(callGet({ action: 'rss', token: 'test-rss-token' }).ok).toBe(false);
    props.RSS_TOKEN = 'test-rss-token';
    expect(callGet({ action: 'rss', token: 'test-token' }).ok).toBe(false);
    expect(callGet({ action: 'rss' }).ok).toBe(false);
  });

  it('returns an RSS 2.0 document with both calendars\u2019 events', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({ id: 'm1', title: 'Meeting', start: at('10:00'), end: at('11:00') })],
    };
    calendars['dummy-family@example.com'] = {
      getEvents: () => [makeEvent({ id: 'f1', title: 'Family dinner', start: at('19:00'), end: at('20:00') })],
    };
    const xml = rss();
    expect(xml).toContain('<rss version="2.0">');
    expect(xml).toContain('<title>Meeting</title>');
    expect(xml).toContain('<title>Family dinner</title>');
    // Newest first.
    expect(xml.indexOf('Family dinner')).toBeLessThan(xml.indexOf('Meeting'));
    // JST label and source in the description.
    expect(xml).toContain('11月24日（火） 10:00–11:00 / main');
    expect(xml).toContain('11月24日（火） 19:00–20:00 / family');
    // pubDate is the start instant in RFC 822 form; guid pairs id + start.
    expect(xml).toContain('<pubDate>' + new Date(at('10:00')).toUTCString() + '</pubDate>');
    expect(xml).toContain('m1@' + new Date(at('10:00')).toISOString());
  });

  it('does not apply EXCLUDE_WORDS to the family calendar', () => {
    calendars['dummy-family@example.com'] = {
      getEvents: () => [makeEvent({ title: 'NGWORD event', start: at('19:00'), end: at('20:00') })],
    };
    expect(rss()).toContain('<title>NGWORD event</title>');
  });

  it('drops declined events but keeps all-day ones', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Declined', start: at('19:00'), end: at('20:00'), status: 'NO' }),
        makeEvent({ title: 'Holiday', start: at('00:00'), end: '2026-11-25T00:00:00+09:00', allDay: true }),
      ],
    };
    const xml = rss();
    expect(xml).not.toContain('Declined');
    expect(xml).toContain('<title>Holiday</title>');
    expect(xml).toContain('11月24日（火） 終日 / main');
  });

  it('covers today through 7 days ahead, not beyond', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Day7', start: '2026-12-01T10:00:00+09:00', end: '2026-12-01T11:00:00+09:00' }),
        makeEvent({ title: 'Day8', start: '2026-12-02T10:00:00+09:00', end: '2026-12-02T11:00:00+09:00' }),
      ],
    };
    const xml = rss();
    expect(xml).toContain('<title>Day7</title>');
    expect(xml).not.toContain('Day8');
  });

  it('escapes XML in titles and locations', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({ title: 'A & B <test>', start: at('10:00'), end: at('11:00'), location: 'Room "1"' })],
    };
    const xml = rss();
    expect(xml).toContain('<title>A &amp; B &lt;test&gt;</title>');
    expect(xml).toContain('@ Room &quot;1&quot;');
  });

  it('includes the event description after the date/time line', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({
        title: 'Trip',
        start: at('10:00'),
        end: at('11:00'),
        description: 'Line 1: take the train\nLine 2: exit 3 & walk',
      })],
    };
    const xml = rss();
    expect(xml).toContain(
      '11月24日（火） 10:00–11:00 / main\nLine 1: take the train\nLine 2: exit 3 &amp; walk'
    );
  });

  it('reduces an HTML description to plain text', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [makeEvent({
        title: 'Trip',
        start: at('10:00'),
        end: at('11:00'),
        description: '<p>First</p><p>Second<br>Third</p>',
      })],
    };
    const xml = rss();
    expect(xml).toContain('/ main\nFirst\nSecond\nThird');
    expect(xml).not.toContain('&lt;p&gt;');
  });

  it('keeps events whose description cannot be read', () => {
    const ev = makeEvent({ title: 'No description API', start: at('10:00'), end: at('11:00') });
    delete ev.getDescription;
    calendars['dummy-main@example.com'] = { getEvents: () => [ev] };
    const xml = rss();
    expect(xml).toContain('<title>No description API</title>');
    expect(xml).toContain('11月24日（火） 10:00–11:00 / main');
  });
});

describe('statusboard summary', () => {
  // Dummy fixtures only: "now" is pinned to a made-up 2030 morning
  // (Asia/Tokyo), so today is 2030-01-01 and tomorrow is 2030-01-02.
  const summary = (token = 'test-statusboard-token') =>
    callGet({ action: 'statusboard_summary', token });
  const on = (date, hhmm) => `${date}T${hhmm}:00+09:00`;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(on('2030-01-01', '09:00')));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with {ok:false} only when the token is unset or mismatches', () => {
    delete props.STATUSBOARD_TOKEN;
    expect(summary()).toEqual({ ok: false });
    props.STATUSBOARD_TOKEN = 'test-statusboard-token';
    expect(summary('wrong')).toEqual({ ok: false });
    expect(callGet({ action: 'statusboard_summary' })).toEqual({ ok: false });
    // The digest and RSS tokens do not open this action.
    expect(summary('test-token')).toEqual({ ok: false });
    expect(summary('test-rss-token')).toEqual({ ok: false });
  });

  it('refuses with {ok:false} only when calendar ids are unset', () => {
    delete props.MAIN_CALENDAR_ID;
    expect(summary()).toEqual({ ok: false });
  });

  it('returns today\u2019s and tomorrow\u2019s events with titles', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy afternoon', start: on('2030-01-02', '15:00'), end: on('2030-01-02', '16:00') }),
        makeEvent({ title: 'Dummy meeting', start: on('2030-01-01', '10:00'), end: on('2030-01-01', '11:00') }),
      ],
    };
    calendars['dummy-family@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy family plan', start: on('2030-01-02', '09:00'), end: on('2030-01-02', '10:00') }),
      ],
    };
    expect(summary()).toEqual({
      ok: true,
      today: [
        { start: '2030-01-01T10:00:00+09:00', title: 'Dummy meeting' },
      ],
      tomorrow: [
        { start: '2030-01-02T09:00:00+09:00', title: 'Dummy family plan' },
        { start: '2030-01-02T15:00:00+09:00', title: 'Dummy afternoon' },
      ],
      upcoming: [
        { start: '2030-01-01T10:00:00+09:00', title: 'Dummy meeting' },
        { start: '2030-01-02T09:00:00+09:00', title: 'Dummy family plan' },
        { start: '2030-01-02T15:00:00+09:00', title: 'Dummy afternoon' },
      ],
      next: { start: '2030-01-01T10:00:00+09:00', title: 'Dummy meeting' },
      asOf: '2030-01-01T09:00:00+09:00',
    });
  });

  it('returns empty today/tomorrow/upcoming and next:null when nothing is coming up', () => {
    expect(summary()).toEqual({
      ok: true, today: [], tomorrow: [], upcoming: [], next: null,
      asOf: '2030-01-01T09:00:00+09:00',
    });
  });

  it('upcoming reaches future days beyond tomorrow, up to 30 days ahead', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy past', start: on('2030-01-01', '07:00'), end: on('2030-01-01', '08:00') }),
        makeEvent({ title: 'Dummy next week', start: on('2030-01-08', '10:00'), end: on('2030-01-08', '11:00') }),
        makeEvent({ title: 'Dummy day thirty', start: on('2030-01-31', '10:00'), end: on('2030-01-31', '11:00') }),
        makeEvent({ title: 'Dummy day thirty-one', start: on('2030-02-01', '10:00'), end: on('2030-02-01', '11:00') }),
      ],
    };
    const res = summary();
    expect(res.today).toEqual([
      { start: '2030-01-01T07:00:00+09:00', title: 'Dummy past' },
    ]);
    expect(res.tomorrow).toEqual([]);
    expect(res.upcoming).toEqual([
      { start: '2030-01-08T10:00:00+09:00', title: 'Dummy next week' },
      { start: '2030-01-31T10:00:00+09:00', title: 'Dummy day thirty' },
    ]);
    expect(res.next).toEqual({ start: '2030-01-08T10:00:00+09:00', title: 'Dummy next week' });
  });

  it('skips past and already-started events when picking next', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy past', start: on('2030-01-01', '07:00'), end: on('2030-01-01', '08:00') }),
        makeEvent({ title: 'Dummy ongoing', start: on('2030-01-01', '08:30'), end: on('2030-01-01', '09:30') }),
        makeEvent({ title: 'Dummy tomorrow', start: on('2030-01-02', '09:00'), end: on('2030-01-02', '10:00') }),
      ],
    };
    expect(summary().next).toEqual({ start: '2030-01-02T09:00:00+09:00', title: 'Dummy tomorrow' });
  });

  it('looks through the next 30 days for next, not beyond', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy day thirty-one', start: on('2030-02-01', '10:00'), end: on('2030-02-01', '11:00') }),
      ],
    };
    expect(summary().next).toBe(null);
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy day thirty', start: on('2030-01-31', '10:00'), end: on('2030-01-31', '11:00') }),
      ],
    };
    expect(summary().next).toEqual({ start: '2030-01-31T10:00:00+09:00', title: 'Dummy day thirty' });
  });

  it('drops declined, all-day and excluded family events', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy declined', start: on('2030-01-01', '10:00'), end: on('2030-01-01', '11:00'), status: 'NO' }),
        makeEvent({ title: 'Dummy holiday', start: on('2030-01-02', '00:00'), end: on('2030-01-03', '00:00'), allDay: true }),
        // EXCLUDE_WORDS applies to the family calendar only.
        makeEvent({ title: 'NGWORD on main', start: on('2030-01-01', '12:00'), end: on('2030-01-01', '13:00') }),
      ],
    };
    calendars['dummy-family@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'NGWORD event', start: on('2030-01-01', '11:00'), end: on('2030-01-01', '12:00') }),
        makeEvent({ title: 'NGWORD tomorrow', start: on('2030-01-02', '09:00'), end: on('2030-01-02', '10:00') }),
      ],
    };
    const res = summary();
    expect(res.next).toEqual({ start: '2030-01-01T12:00:00+09:00', title: 'NGWORD on main' });
    expect(res.tomorrow).toEqual([]);
    expect(res.upcoming).toEqual([
      { start: '2030-01-01T12:00:00+09:00', title: 'NGWORD on main' },
    ]);
  });

  it('bounds tomorrow to the next Asia/Tokyo calendar day', () => {
    calendars['dummy-main@example.com'] = {
      getEvents: () => [
        makeEvent({ title: 'Dummy late today', start: on('2030-01-01', '23:00'), end: on('2030-01-01', '23:30') }),
        makeEvent({ title: 'Dummy midnight', start: on('2030-01-02', '00:00'), end: on('2030-01-02', '00:30') }),
        makeEvent({ title: 'Dummy day after', start: on('2030-01-03', '00:00'), end: on('2030-01-03', '00:30') }),
      ],
    };
    expect(summary().today).toEqual([
      { start: '2030-01-01T23:00:00+09:00', title: 'Dummy late today' },
    ]);
    expect(summary().tomorrow).toEqual([
      { start: '2030-01-02T00:00:00+09:00', title: 'Dummy midnight' },
    ]);
  });
});

describe('setup', () => {
  it('generates STATUSBOARD_TOKEN without overwriting existing tokens', () => {
    delete props.STATUSBOARD_TOKEN;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    Code.setup();
    expect(props.STATUSBOARD_TOKEN).toBeTruthy();
    expect(props.API_TOKEN).toBe('test-token');
    expect(props.RSS_TOKEN).toBe('test-rss-token');
  });
});
