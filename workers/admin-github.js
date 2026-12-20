const REPO = 'singhsaurabhsohan/SQUARGRAPH-Screen';
export const BRANCH = 'main';
export const CONFIG_PATH = 'assets/data/covers.json';
export const CATALOGUE_PATH = 'assets/data/catalogue.json';
const encoder = new TextEncoder();
export async function gh(env, path, init = {}) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'User-Agent': 'varta-admin', 'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {})
    }
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw Object.assign(new Error(detail.message || `GitHub ${response.status}`), { status: response.status });
  }
  return response.status === 204 ? null : response.json();
}
export const fromB64 = value => new TextDecoder().decode(Uint8Array.from(atob(value.replace(/\n/g, '')), c => c.charCodeAt(0)));
export const toB64 = value => { let s = ''; encoder.encode(value).forEach(b => { s += String.fromCharCode(b); }); return btoa(s); };

export const gitSha = /^[0-9a-f]{40}$/;
export const liveHead = async env => (await gh(env, `git/ref/heads/${BRANCH}`)).object.sha;

export async function liveJson(env, path, ref) {
  try {
    const file = await gh(env, `contents/${path}?ref=${ref}`);
    return JSON.parse(fromB64(file.content));
  } catch (error) {
    if (error.status === 404) return {};
    throw error;
  }
}

export async function gitTree(env, commit) {
  const { tree } = await gh(env, `git/commits/${commit}`);
  return tree.sha;
}

export async function managedTree(env, commit) {
  const { tree, truncated } = await gh(env, `git/trees/${await gitTree(env, commit)}?recursive=1`);
  if (truncated) throw new Error('The repository tree is too large to restore safely.');
  return tree.filter(file => file.type === 'blob' && (file.path === CONFIG_PATH || file.path === CATALOGUE_PATH ||
    /^assets\/covers\/[\w.-]+\.(?:webp|png|jpg)$/.test(file.path)));
}

export async function prepareCommit(env, job, entries) {
  const request = (path, data) => gh(env, path, { method: 'POST', body: JSON.stringify(data) });
  const tree = await request('git/trees', { base_tree: await gitTree(env, job.base), tree: entries });
  const identity = {
    name: 'VARTA Publisher', email: 'varta-publisher@users.noreply.github.com',
    date: new Date(job.created_at * 1000).toISOString().replace('.000Z', 'Z'),
  };
  const message = job.restore_source ? 'VARTA: restore previous live content' : 'VARTA: publish approved content';
  const commit = await request('git/commits', {
    message: `${message}\n\nPublication: ${job.id}`, tree: tree.sha, parents: [job.base], author: identity, committer: identity,
  });
  return commit.sha;
}

export async function containsCommit(env, current, prepared) {
  if (current === prepared) return true;
  if (!prepared) return false;
  const comparison = await gh(env, `compare/${prepared}...${current}`);
  return comparison.status === 'ahead' || comparison.status === 'identical';
}

function packet(line) {
  return `${(encoder.encode(line).length + 4).toString(16).padStart(4, '0')}${line}`;
}

function reportStatus(bytes) {
  const result = [];
  const decoder = new TextDecoder();
  for (let i = 0; i + 4 <= bytes.length;) {
    const prefix = decoder.decode(bytes.slice(i, i + 4));
    if (!/^[0-9a-f]{4}$/.test(prefix)) break;
    const length = Number.parseInt(prefix, 16);
    if (!length) break;
    if (length < 4 || i + length > bytes.length) break;
    result.push(decoder.decode(bytes.slice(i + 4, i + length)).trimEnd());
    i += length;
  }
  return result;
}

export async function moveLiveRef(env, base, next) {
  if (!gitSha.test(base) || !gitSha.test(next)) throw new Error('Invalid publish commit.');
  const commit = await gh(env, `git/commits/${next}`);
  if (commit.parents?.length !== 1 || commit.parents[0].sha !== base) throw new Error('The prepared commit is not a fast-forward.');
  if (await liveHead(env) !== base) return false;
  // receive-pack compares the expected old SHA under its ref lock. The GitHub
  // REST update-ref endpoint has no expected-old-SHA parameter.
  const ref = `refs/heads/${BRANCH}`;
  const command = encoder.encode(packet(`${base} ${next} ${ref}\0report-status\n`) + '0000');
  // The Git Data API already stored all objects. This is a valid empty Git pack.
  const emptyPack = Uint8Array.from('5041434b0000000200000000029d08823bd8a8eab510ad6ac75c823cfd3ed31e'.match(/../g),
    byte => Number.parseInt(byte, 16));
  const body = new Uint8Array(command.length + emptyPack.length);
  body.set(command);
  body.set(emptyPack, command.length);
  const response = await fetch(`https://github.com/${REPO}.git/git-receive-pack`, {
    method: 'POST', redirect: 'error', body,
    headers: {
      Authorization: `Basic ${btoa(`x-access-token:${env.GITHUB_TOKEN}`)}`,
      'Content-Type': 'application/x-git-receive-pack-request',
      Accept: 'application/x-git-receive-pack-result',
    },
  });
  if (!response.ok) throw Object.assign(new Error('GitHub refused the branch update.'), { status: response.status });
  const result = reportStatus(new Uint8Array(await response.arrayBuffer()));
  if (result[0] === 'unpack ok' && result.includes(`ok ${ref}`)) return true;
  if (await liveHead(env) !== base) return false;
  throw Object.assign(new Error('GitHub did not allow the branch update.'), { status: 403 });
}
