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

export async function moveLiveRef(env, base, next) {
  if (!gitSha.test(base) || !gitSha.test(next)) throw new Error('Invalid publish commit.');
  const commit = await gh(env, `git/commits/${next}`);
  if (commit.parents?.length !== 1 || commit.parents[0].sha !== base) throw new Error('The prepared commit is not a fast-forward.');
  if (await liveHead(env) !== base) return false;
  try {
    await gh(env, `git/refs/heads/${BRANCH}`, {
      method: 'PATCH', body: JSON.stringify({ sha: next, force: false }),
    });
    return true;
  } catch (error) {
    if (error.status === 422) return false;
    throw error;
  }
}

export async function managedFingerprint(env, commit) {
  const tree = async sha => {
    if (!sha) return [];
    const result = await gh(env, `git/trees/${sha}`);
    if (result.truncated || !Array.isArray(result.tree)) throw new Error('GitHub returned an incomplete tree.');
    return result.tree;
  };
  const find = (items, path) => items.find(item => item.path === path);
  const root = await tree(await gitTree(env, commit));
  const directory = (items, path) => {
    const item = find(items, path);
    return item?.type === 'tree' ? item.sha : null;
  };
  const assets = await tree(directory(root, 'assets'));
  const data = await tree(directory(assets, 'data'));
  return JSON.stringify([
    find(data, 'covers.json'), find(data, 'catalogue.json'), find(assets, 'covers'),
  ].map(item => item ? [item.mode, item.type, item.sha] : null));
}
