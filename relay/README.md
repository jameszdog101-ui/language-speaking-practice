# 固定地區 Gemini 中繼站（Google Cloud Run）

這個零外部套件的 Node.js 輕量服務將 Cloudflare Worker（包含 `VocabularyWorkflow` 背景任務）的 Gemini API 請求固定由 Google Cloud Run（`us-central1`）送出，避免手機／平板經 Cloudflare Anycast 落到香港（`HKG`）等不支援機房而出現地區限制錯誤。

資料流僅經過 **Cloudflare → Google Cloud Run → Google Gemini API**，不經過第三家雲端商。

## 安全設計

* **強制驗證密鑰**：啟動時必須設定 `GEMINI_RELAY_SECRET`（至少 16 字元），未帶正確 `x-relay-token` 標頭一律回傳 `403`。
* **嚴格路徑白名單**：僅放行 `GET /v1beta/models/gemini-*` 與 `POST /v1beta/models/gemini-*:generateContent`，不接受任何 query string 或其他路徑。
* **標頭隔離**：只轉送 `x-goog-api-key` 與 `content-type: application/json`，不記錄金鑰、密鑰或請求內容。

---

## 一鍵互動式 CLI 部署（推薦）

在專案根目錄的終端機執行：

```powershell
node relay/deploy-cloudrun.mjs
```

腳本會自動引導完成：
1. 登入 Google Cloud（`gcloud auth login`）與選擇 GCP 專案（並檢查計費狀態）
2. 啟用 Cloud Run / Cloud Build / Artifact Registry API
3. 於記憶體產生 64 字元隨機 `GEMINI_RELAY_SECRET`
4. 部署 `./relay` 至 Cloud Run `us-central1`（Tier 1，每月 200 萬次請求免費額度）
5. 驗證 `/health` 與未授權封鎖（`403`）
6. 自動將 `GEMINI_RELAY_URL` 與 `GEMINI_RELAY_SECRET` 寫入 Cloudflare Worker（`feature-staging` / `language-speaking-practice`）並部署 Worker
7. （選用）於終端機以 `*` 遮罩詢問 Gemini API Key 即時實測（不存檔、不顯示）

---

## 手動部署指令參考

```bash
gcloud config set project <你的-GCP-PROJECT-ID>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

gcloud run deploy gemini-region-relay \
  --source ./relay \
  --region us-central1 \
  --allow-unauthenticated \
  --timeout=180 \
  --memory=256Mi \
  --cpu=1 \
  --concurrency=80 \
  --min-instances=0 \
  --max-instances=10 \
  --set-env-vars="RELAY_REGION=us-central1,GEMINI_RELAY_SECRET=<64字元隨機密鑰>"
```

接著設定 Cloudflare Worker Secrets 並部署：

```powershell
npx wrangler secret put GEMINI_RELAY_URL --env feature-staging
npx wrangler secret put GEMINI_RELAY_SECRET --env feature-staging
npx wrangler deploy --env feature-staging
```
