import fs from 'node:fs';

const TOKEN = process.env.GH_TOKEN;
const BARK_KEY = process.env.BARK_KEY;
const BARK_SERVER = (process.env.BARK_SERVER || 'https://api.day.app').replace(/\/$/, '');
const STATE = 'state.json';
const PER_REPO = Number(process.env.PER_REPO || 10); // 每个仓库取最近 N 条 release
const MAX_PUSH_PER_RUN = Number(process.env.MAX_PUSH_PER_RUN || 20); // 单次最多推送条数，防刷屏

if (!TOKEN) throw new Error('缺少环境变量 GH_TOKEN');
if (!BARK_KEY) throw new Error('缺少环境变量 BARK_KEY');

const state = fs.existsSync(STATE)
  ? JSON.parse(fs.readFileSync(STATE, 'utf8'))
  : { repos: {} };

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};

async function api(url) {
  const res = await fetch(url, { headers });
  if (res.status === 403) {
    throw new Error(`GitHub API 限流/权限不足 (403): ${(await res.text()).slice(0, 160)}`);
  }
  if (!res.ok) throw new Error(`${res.status} ${url} :: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

// 1. 分页拉取全部 starred 仓库
const starred = [];
for (let page = 1; ; page++) {
  const batch = await api(`https://api.github.com/user/starred?per_page=100&page=${page}`);
  starred.push(...batch);
  if (batch.length < 100) break;
}
console.log(`starred 仓库数: ${starred.length}`);

// 2. 遍历每个仓库，取最近 PER_REPO 条 release（含 pre-release，排除 draft）
const firstRun = Object.keys(state.repos).length === 0;
const pending = [];
for (const repo of starred) {
  const full = repo.full_name;
  try {
    const releases = await api(
      `https://api.github.com/repos/${full}/releases?per_page=${PER_REPO}`
    );
    // draft 不推送；stable 和 prerelease 都要
    const visible = releases.filter((r) => !r.draft);
    const ids = visible.map((r) => r.id);
    const prev = state.repos[full];

    if (!prev || !prev.ids) {
      // 首次运行：只建基线，不推送
      state.repos[full] = { ids };
      continue;
    }

    const known = new Set(prev.ids);
    const fresh = visible.filter((r) => !known.has(r.id));
    for (const r of fresh) {
      pending.push({ repo: full, html_url: repo.html_url, release: r });
    }
    state.repos[full] = { ids };
  } catch (e) {
    console.warn(`skip ${full}: ${e.message}`);
  }
}

console.log(`${firstRun ? '首次运行，已建立基线' : `发现 ${pending.length} 条新 release`}`);

// 3. 逐条推送到 Bark（每条可点击跳转到对应 release）
const send = pending.slice(0, MAX_PUSH_PER_RUN);
for (const { repo, release } of send) {
  const tag = release.tag_name;
  const isPre = release.prerelease;
  const title = `${isPre ? '🧪 PRE' : '🚀'}|${repo}|${tag}`;
  const body = (release.name || tag) + '\n\n' + (release.body || '').slice(0, 500);

  try {
    const res = await fetch(`${BARK_SERVER}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_key: BARK_KEY,
        title,
        body,
        url: release.html_url,
        group: 'GitHub Release',
      }),
    });
    console.log(`push ${repo} ${tag}:`, res.status, await res.text());
  } catch (e) {
    console.warn(`push failed ${repo} ${tag}: ${e.message}`);
  }
}

if (pending.length > MAX_PUSH_PER_RUN) {
  console.warn(`本次有 ${pending.length} 条更新，超过上限 ${MAX_PUSH_PER_RUN}，其余下次运行补推`);
}

fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
