import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const RESULT_PATH = path.join(ROOT_DIR, '.wrangler', 'relay-deploy-result.json');

const SERVICE_NAME = process.env.RELAY_SERVICE_NAME || 'gemini-region-relay';
const RELAY_REGION = process.env.RELAY_REGION || 'us-central1';
const CF_ENV = process.env.CF_ENV || 'feature-staging';
const NPX_CMD = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const GCLOUD_CMD = process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud';

function buildGcloudEnv() {
  const env = { ...process.env };
  if (process.platform !== 'win32') return env;
  const candidates = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'),
    'C:\\Program Files (x86)\\Google\\Cloud SDK\\google-cloud-sdk\\bin',
    'C:\\Program Files\\Google\\Cloud SDK\\google-cloud-sdk\\bin',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'gcloud.cmd'))) {
      env.PATH = `${dir};${env.PATH || ''}`;
      break;
    }
  }
  return env;
}

const GCLOUD_ENV = buildGcloudEnv();

function run(cmd, args, { cwd = ROOT_DIR, input, capture = false, env = process.env } = {}) {
  return spawnSync(cmd, args, {
    cwd,
    env,
    shell: process.platform === 'win32',
    input,
    encoding: 'utf8',
    stdio: capture ? ['pipe', 'pipe', 'pipe'] : [input !== undefined ? 'pipe' : 'inherit', 'inherit', 'inherit'],
  });
}

function promptLine(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptMasked(question) {
  return new Promise(resolve => {
    process.stdout.write(question);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', chunk => { data += chunk; });
      stdin.on('end', () => resolve(data.trim()));
      return;
    }
    let value = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n已取消。\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          process.stdout.write('*');
        }
      }
    };
    stdin.on('data', onData);
  });
}

function saveResult(data) {
  fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });
  fs.writeFileSync(RESULT_PATH, JSON.stringify({ ...data, timestamp: new Date().toISOString() }, null, 2));
}

function extractHostUrl(text, suffix) {
  const matches = String(text || '').match(/https:\/\/[^\s"'`<>]+/g) || [];
  const filtered = matches
    .map(u => u.replace(/[),.;]+$/, '').replace(/\/+$/, ''))
    .filter(u => {
      try { return new URL(u).hostname.endsWith(suffix); } catch { return false; }
    });
  return filtered[filtered.length - 1] || '';
}

async function fetchWithRetry(url, init = {}, attempts = 5, delayMs = 2000) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
      if (res.status !== 404 && res.status < 500) return res;
      if (i === attempts - 1) return res;
    } catch (error) {
      lastError = error;
      if (i === attempts - 1) throw lastError;
    }
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw lastError;
}

async function main() {
  console.log('==================================================================');
  console.log(` Google Cloud Run（${RELAY_REGION}）固定地區 Gemini 中繼站部署精靈`);
  console.log('==================================================================');
  console.log(`目標 Cloudflare 環境：${CF_ENV}（language-speaking-practice）`);
  console.log('資料路徑：瀏覽器 → Cloudflare Worker → Google Cloud Run → Google Gemini\n');

  const version = run(GCLOUD_CMD, ['--version'], { capture: true, env: GCLOUD_ENV });
  if (version.status !== 0) {
    throw new Error('找不到 gcloud CLI。請確認 Google Cloud SDK 已安裝完成，或重開終端機後再執行。');
  }

  // Step 1: Google Cloud auth
  console.log('[1/7] 檢查 Google Cloud 登入狀態...');
  let activeAccount = run(GCLOUD_CMD, ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], { capture: true, env: GCLOUD_ENV }).stdout.trim();
  if (!activeAccount) {
    console.log('尚未登入 Google Cloud，即將開啟瀏覽器進行登入...\n');
    const login = run(GCLOUD_CMD, ['auth', 'login'], { env: GCLOUD_ENV });
    if (login.status !== 0) throw new Error('Google Cloud 登入失敗或已取消。');
    activeAccount = run(GCLOUD_CMD, ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], { capture: true, env: GCLOUD_ENV }).stdout.trim();
    if (!activeAccount) throw new Error('無法取得已登入的 Google 帳號。');
  }
  console.log(`✓ 已登入 Google 帳號：${activeAccount}\n`);

  // Step 2: Select GCP Project & verify billing
  let projectId = String(process.env.GCP_PROJECT || '').trim();
  if (!projectId) {
    console.log('[2/7] 列出你的 Google Cloud 專案...');
    run(GCLOUD_CMD, ['projects', 'list', '--format=table(projectId,name)'], { env: GCLOUD_ENV });
    const currentProject = run(GCLOUD_CMD, ['config', 'get-value', 'project'], { capture: true, env: GCLOUD_ENV }).stdout.trim();
    const promptText = currentProject && currentProject !== '(unset)'
      ? `\n請輸入要部署的 GCP Project ID（直接按 Enter 使用 ${currentProject}）：`
      : '\n請輸入要部署的 GCP Project ID（例如 my-gemini-relay）：';
    const projectInput = await promptLine(promptText);
    projectId = projectInput || (currentProject !== '(unset)' ? currentProject : '');
  } else {
    console.log(`[2/7] 使用指定 GCP 專案：${projectId}`);
  }
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
    throw new Error(`Project ID 格式無效：「${projectId}」。請從上方 PROJECT_ID 欄位複製。`);
  }
  const setProj = run(GCLOUD_CMD, ['config', 'set', 'project', projectId], { env: GCLOUD_ENV });
  if (setProj.status !== 0) throw new Error('切換 GCP 專案失敗。');

  for (let checkAttempt = 0; checkAttempt < 3; checkAttempt++) {
    const billing = run(
      GCLOUD_CMD,
      ['billing', 'projects', 'describe', projectId, '--format=value(billingEnabled)'],
      { capture: true, env: GCLOUD_ENV },
    );
    const enabled = billing.stdout.trim().toLowerCase() === 'true';
    if (enabled || billing.status !== 0) {
      if (enabled) console.log(`✓ 專案 ${projectId} 已啟用計費帳戶（Cloud Run us-central1 享每月 200 萬次免費額度）。\n`);
      break;
    }
    if (!process.stdin.isTTY) {
      throw new Error(`專案 ${projectId} 尚未連結計費帳戶。`);
    }
    console.log(`\n⚠ 專案 ${projectId} 尚未連結計費帳戶（Cloud Run 需要連結計費帳戶才能部署，免費額度內帳單為 $0）。`);
    console.log(`請在瀏覽器開啟此連結綁定計費帳戶：\n  https://console.cloud.google.com/billing/linkedaccount?project=${projectId}`);
    await promptLine('綁定完成後請按 Enter 繼續檢查...');
  }

  // Step 3: Enable required GCP APIs
  console.log('[3/7] 啟用 Cloud Run / Cloud Build / Artifact Registry API（首次約需 30–60 秒）...');
  const enableApis = run(
    GCLOUD_CMD,
    ['services', 'enable', 'run.googleapis.com', 'cloudbuild.googleapis.com', 'artifactregistry.googleapis.com', '--project', projectId],
    { env: GCLOUD_ENV },
  );
  if (enableApis.status !== 0) {
    throw new Error('啟用 Google Cloud API 失敗，請確認該專案已綁定計費帳戶且帳號具編輯權限。');
  }
  console.log('✓ 必要 API 已就緒。\n');

  // Step 4: Relay secret
  console.log('[4/7] 設定中繼站專用驗證密鑰（GEMINI_RELAY_SECRET）');
  let relaySecret = '';
  if (process.env.AUTO_SECRET === '1') {
    relaySecret = crypto.randomBytes(32).toString('hex');
    console.log('✓ 已於記憶體自動產生 64 字元隨機密鑰（絕不顯示於聊天室）。\n');
  } else {
    const customSecret = await promptMasked('直接按 Enter 自動產生 64 字元隨機密鑰，或輸入自訂密鑰（至少 16 字元）：');
    relaySecret = customSecret;
    if (!relaySecret) {
      relaySecret = crypto.randomBytes(32).toString('hex');
      console.log('✓ 已於記憶體自動產生 64 字元隨機密鑰（絕不顯示於聊天室）。\n');
    } else if (relaySecret.length < 16) {
      throw new Error('自訂密鑰長度不足 16 字元。');
    }
  }

  // Step 5: Deploy to Google Cloud Run (us-central1)
  console.log(`[5/7] 正在部署 ./relay 至 Google Cloud Run（${RELAY_REGION}，首次建置約需 1–2 分鐘）...`);
  fs.mkdirSync(path.join(ROOT_DIR, '.wrangler'), { recursive: true });
  const relEnvFile = '.wrangler/.relay-env.yaml';
  const absEnvFile = path.join(ROOT_DIR, '.wrangler', '.relay-env.yaml');
  fs.writeFileSync(
    absEnvFile,
    `RELAY_REGION: ${JSON.stringify(RELAY_REGION)}\nGEMINI_RELAY_SECRET: ${JSON.stringify(relaySecret)}\n`,
    { mode: 0o600 },
  );
  let deploy;
  try {
    deploy = run(
      GCLOUD_CMD,
      [
        'run', 'deploy', SERVICE_NAME,
        '--source', './relay',
        '--region', RELAY_REGION,
        '--project', projectId,
        '--allow-unauthenticated',
        '--timeout=180',
        '--memory=256Mi',
        '--cpu=1',
        '--concurrency=80',
        '--min-instances=0',
        '--max-instances=10',
        '--env-vars-file', relEnvFile,
        '--quiet',
      ],
      { env: GCLOUD_ENV },
    );
  } finally {
    fs.rmSync(absEnvFile, { force: true });
  }
  if (deploy.status !== 0) {
    throw new Error('Google Cloud Run 部署失敗。請檢視上方輸出訊息。');
  }

  const desc = run(
    GCLOUD_CMD,
    ['run', 'services', 'describe', SERVICE_NAME, '--region', RELAY_REGION, '--project', projectId, '--format=value(status.url)'],
    { capture: true, env: GCLOUD_ENV },
  );
  const relayUrl = desc.stdout.trim().replace(/\/+$/, '');
  if (!relayUrl.startsWith('https://')) {
    throw new Error('無法讀取 Cloud Run 服務網址。');
  }
  console.log(`\n✓ Cloud Run 中繼站網址：${relayUrl}`);

  console.log('正在驗證中繼站健康狀態與未授權保護...');
  const healthRes = await fetchWithRetry(`${relayUrl}/health`);
  const healthJson = await healthRes.json().catch(() => null);
  if (!healthRes.ok || !healthJson?.ok) {
    throw new Error(`Cloud Run /health 驗證失敗（HTTP ${healthRes.status}）。`);
  }
  const unauthRes = await fetch(`${relayUrl}/v1beta/models/gemini-3.6-flash`, { signal: AbortSignal.timeout(15000) });
  if (unauthRes.status !== 403 || unauthRes.headers.get('x-gemini-relay-error') !== 'unauthorized') {
    throw new Error(`未授權驗證異常（預期 HTTP 403 unauthorized，實際 HTTP ${unauthRes.status}）。`);
  }
  console.log(`✓ 中繼站正常運作（region=${healthJson.region || RELAY_REGION}），未帶密鑰存取已正確擋下（HTTP 403）。\n`);

  // Step 6: Configure Cloudflare Worker secrets & deploy
  console.log(`[6/7] 正在寫入 Cloudflare Worker Secrets（--env ${CF_ENV}）並部署 Worker...`);
  const putUrl = run(NPX_CMD, ['wrangler', 'secret', 'put', 'GEMINI_RELAY_URL', '--env', CF_ENV], { input: relayUrl });
  if (putUrl.status !== 0) throw new Error('寫入 Cloudflare GEMINI_RELAY_URL 失敗。');
  const putSecret = run(NPX_CMD, ['wrangler', 'secret', 'put', 'GEMINI_RELAY_SECRET', '--env', CF_ENV], { input: relaySecret });
  if (putSecret.status !== 0) throw new Error('寫入 Cloudflare GEMINI_RELAY_SECRET 失敗。');

  const cfDeploy = run(NPX_CMD, ['wrangler', 'deploy', '--env', CF_ENV], { capture: true });
  if (cfDeploy.stderr) process.stderr.write(cfDeploy.stderr);
  if (cfDeploy.stdout) process.stdout.write(cfDeploy.stdout);
  if (cfDeploy.status !== 0) throw new Error('Cloudflare Worker 部署失敗。');

  const workerUrl = extractHostUrl(cfDeploy.stdout, '.workers.dev') || extractHostUrl(cfDeploy.stderr, '.workers.dev');
  let workerHealth = null;
  if (workerUrl) {
    console.log(`\n正在檢查網站狀態：${workerUrl}/api/health`);
    const whRes = await fetchWithRetry(`${workerUrl}/api/health`);
    workerHealth = await whRes.json().catch(() => null);
    console.log(`✓ Worker 狀態：${JSON.stringify(workerHealth)}`);
  }
  console.log('');

  // Step 7: Optional live Gemini API Key verification from terminal
  console.log('[7/7]（選用）透過 Google Cloud Run（us-central1）即時實測你的 Gemini API Key');
  const apiKey = process.env.SKIP_LIVE_KEY === '1'
    ? ''
    : await promptMasked('請貼上 Gemini API Key（以 * 遮罩，僅即時測試絕不存檔；直接按 Enter 可略過）：');
  let liveCheck = { skipped: true };
  if (apiKey) {
    console.log('正在透過 Cloud Run 美國機房向 Google 查詢 gemini-3.6-flash 模型...');
    const testRes = await fetch(`${relayUrl}/v1beta/models/gemini-3.6-flash`, {
      headers: {
        'x-relay-token': relaySecret,
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(15000),
    });
    const regionHeader = testRes.headers.get('x-gemini-relay-region');
    const data = await testRes.json().catch(() => null);
    if (testRes.ok && Array.isArray(data?.supportedGenerationMethods)) {
      console.log(`✓ 實測成功！HTTP ${testRes.status}（中繼機房：${regionHeader || RELAY_REGION}），支援 generateContent。`);
      liveCheck = { skipped: false, ok: true, status: testRes.status, region: regionHeader || RELAY_REGION };
    } else {
      const errMsg = data?.error?.message || data?.relayError || `HTTP ${testRes.status}`;
      console.log(`✗ 實測回傳 HTTP ${testRes.status}（中繼機房：${regionHeader || RELAY_REGION}）：${errMsg}`);
      liveCheck = { skipped: false, ok: false, status: testRes.status, region: regionHeader || RELAY_REGION, message: errMsg };
    }
  } else {
    console.log('已略過 CLI 實測；請直接用 Android 手機／平板打開網站點擊「驗證金鑰與模型」測試！');
  }

  saveResult({
    ok: true,
    projectId,
    relayUrl,
    relayRegion: healthJson.region || RELAY_REGION,
    cfEnv: CF_ENV,
    workerUrl,
    workerHealth,
    liveCheck,
  });

  console.log('\n==================================================================');
  console.log(' 全部完成！現在請用 Android 手機／平板實測驗證金鑰與 AI 生成功能。');
  console.log('==================================================================');
}

main().catch(error => {
  console.error(`\n[錯誤] ${error.message}`);
  saveResult({ ok: false, error: error.message });
  process.exit(1);
});
