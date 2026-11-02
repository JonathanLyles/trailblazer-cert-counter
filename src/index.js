// Cloudflare Worker: serves public/ as static assets and relays profile lookups
// to Trailhead, whose API only accepts browser requests from www.salesforce.com.

const UPSTREAM = 'https://profile.api.trailhead.com/graphql';
// The API returns null for role and relationship, but the profile page embeds them
const PROFILE_PAGE = 'https://www.salesforce.com/trailblazer/';
const QUERY =
  'query($slug:String){ profile(slug:$slug){ __typename ... on PublicProfile { name companyName credential { certifications { title dateCompleted maintenanceDueDate status { title expired } } } } } }';
// Agentblazer status (Champion, Innovator, Legend per yearly edition), the query Trailhead's own profile page uses
const AGENTBLAZER_QUERY =
  'query($slug:String){ profile(slug:$slug){ __typename ... on PublicProfile { trailheadStats { learnerStatusLevels { title level edition completedAt } } } } }';
// Leading or trailing dots are refused so a handle like ".." can't change the profile page path
const HANDLE = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/;
const HANDLE_MAX = 80;
const TIMEOUT_MS = 15000;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/profile') {
      if (request.method !== 'GET') {
        return json({ error: 'Use GET /api/profile?handle=<handle>' }, 405);
      }
      const handle = (url.searchParams.get('handle') || '').trim();
      if (handle.length > HANDLE_MAX || !HANDLE.test(handle)) {
        return json({ handle, error: 'Not a valid Trailhead handle' }, 400);
      }
      try {
        return json(await lookup(handle));
      } catch (e) {
        // Keep the reply JSON so the page can show the error on this handle's row
        return json({ handle, error: 'The lookup failed unexpectedly. Try again in a moment.' }, 500);
      }
    }
    return new Response('Not found', { status: 404 });
  },
};

export async function lookup(handle) {
  const [result, details, agentblazer] = await Promise.all([lookupCerts(handle), profileDetails(handle), agentblazerStatus(handle)]);
  if (result.error) return result;
  return {
    ...result,
    employer: details.employer || result.employer || null,
    role: details.role || null,
    relationship: details.relationship || null,
    // Left out when Trailhead's answer couldn't be read; null when nothing has been earned
    ...(agentblazer === undefined ? {} : { agentblazer }),
  };
}

// Runs request(signal) and aborts it if it takes longer than TIMEOUT_MS, body included.
// A plain setTimeout (not AbortSignal.timeout) so tests can drive it with a fake clock.
async function withTimeout(request) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function lookupCerts(handle) {
  return withTimeout((signal) => readCerts(handle, signal));
}

async function readCerts(handle, signal) {
  let res;
  try {
    res = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { slug: handle } }),
      signal,
    });
  } catch (e) {
    return { handle, error: 'Trailhead did not respond. Try again in a moment.' };
  }
  if (!res.ok) {
    return { handle, error: `Trailhead returned HTTP ${res.status}` };
  }
  const body = await res.json().catch(() => null);
  if (!body) {
    return { handle, error: 'Trailhead sent a response that could not be read' };
  }
  if (Array.isArray(body.errors) && body.errors.length) {
    const err = body.errors[0] || {};
    const notFound = err.extensions && err.extensions.code === 'NOT_FOUND';
    if (notFound) return { handle, error: 'No profile with this handle' };
    return { handle, error: text(err.message) || 'Trailhead could not look up this profile' };
  }
  const profile = body.data && body.data.profile;
  if (!profile || profile.__typename !== 'PublicProfile') {
    return { handle, error: 'Profile is not public' };
  }
  const list = profile.credential && profile.credential.certifications;
  const certs = (Array.isArray(list) ? list : [])
    .filter((c) => c && typeof c === 'object')
    .map((c) => ({
      title: text(c.title) || 'Unnamed certification',
      status: (c.status && text(c.status.title)) || null,
      // "Maintenance Due" and "Retired" certs are still held; only expired ones have lapsed
      expired: Boolean(c.status && c.status.expired === true),
      dateCompleted: text(c.dateCompleted),
      maintenanceDueDate: text(c.maintenanceDueDate),
    }));
  return { handle, name: text(profile.name), employer: text(profile.companyName), certs };
}

// The Agentblazer status is optional: if it can't be read, return undefined and keep the certifications
function agentblazerStatus(handle) {
  return withTimeout((signal) => readAgentblazer(handle, signal));
}

async function readAgentblazer(handle, signal) {
  try {
    const res = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: AGENTBLAZER_QUERY, variables: { slug: handle } }),
      signal,
    });
    if (!res.ok) return undefined;
    const body = await res.json();
    if (!body || (Array.isArray(body.errors) && body.errors.length)) return undefined;
    const profile = body.data && body.data.profile;
    const levels = profile && profile.__typename === 'PublicProfile' && profile.trailheadStats && profile.trailheadStats.learnerStatusLevels;
    return Array.isArray(levels) ? latestAgentblazer(levels) : undefined;
  } catch (e) {
    return undefined;
  }
}

// The most recently earned level, or null. Levels still in progress have no completedAt and are
// skipped; `active` only marks the current yearly edition, so it isn't used. Same moment: higher level wins.
export function latestAgentblazer(levels) {
  if (!Array.isArray(levels)) return null;
  let best = null;
  for (const l of levels) {
    if (!l || typeof l !== 'object') continue;
    const title = text(l.title);
    const at = text(l.completedAt) && Date.parse(l.completedAt);
    if (!title || !at) continue;
    const level = Number.isFinite(l.level) ? l.level : 0;
    if (!best || at > best.at || (at === best.at && level > best.level)) {
      best = { at, level, value: { title, level, edition: text(l.edition), completedAt: text(l.completedAt) } };
    }
  }
  return best ? best.value : null;
}

// Upstream values are shown as text, so accept only non-empty strings
function text(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

// Extra profile fields are optional: if the page can't be read, return none
function profileDetails(handle) {
  return withTimeout((signal) => readProfilePage(handle, signal));
}

async function readProfilePage(handle, signal) {
  try {
    const res = await fetch(PROFILE_PAGE + encodeURIComponent(handle), { signal });
    if (!res.ok) return {};
    const p = embeddedProfile(await res.text());
    if (!p || typeof p !== 'object') return {};
    return {
      employer: (p.company && text(p.company.name)) || null,
      role: text(p.role),
      relationship: text(p.relationshipToSalesforce),
    };
  } catch (e) {
    return {};
  }
}

// The page sets `var profile = {...};` in an inline script. Find the matching
// closing brace, skipping braces inside strings, and parse that slice.
function embeddedProfile(html) {
  const MARKER = 'var profile =';
  const marker = html.indexOf(MARKER);
  if (marker < 0) return null;
  // The value must start with "{"; otherwise a later, unrelated object would be read
  const after = marker + MARKER.length;
  const start = after + html.slice(after).search(/\S/);
  if (start < after || html[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i >= 0 && i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch (e) {
        return null;
      }
    }
  }
  return null;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}
