# 部署 DSH Discord Bot 到雲端（Railway / Render）

這個資料夾包含把 Discord bot（連同完整的 DSH agent 引擎）部署到雲端 PaaS 的所有檔案。
部署後，你的電腦關機，bot 仍會繼續在 Discord 上回應——因為它跑在雲端伺服器上。

## 這個 bot 能做什麼（雲端版與本機版相同）

- 在指定頻道跟你聊天（每個頻道一個持久 session，記憶跨重啟保留）
- 13 個原生斜線指令（`/help`、`/search`、`/note`、`/new` …）
- 用 DSH 的完整 agent 引擎：DeepSeek 模型、工具（bash/fs/web/搜尋）、session 持久化

## 重要：與本機版的差異

| 項目 | 本機（現在） | 雲端（部署後） |
|---|---|---|
| 跑在哪 | 你的電腦 | 雲端伺服器 |
| 電腦關機 | bot 離線 | **不受影響** |
| Session 記憶 | `~/.dsh/sessions` | `/data/.dsh/sessions`（持久 volume） |
| 網頁 GUI | 有（localhost） | **無**（只開 Discord，安全） |

雲端版刻意**不開網頁 GUI**——那個介面沒有驗證機制，公開到網路上是安全風險。雲端版只有 Discord 這一個網路介面。

## 需要的環境變數

在雲端平台的 dashboard 設定（不要寫進程式碼）：

| 變數 | 值 | 用途 |
|---|---|---|
| `DISCORD_BOT_TOKEN` | 你的 bot token（同本機用的） | 連線 Discord |
| `DEEPSEEK_API_KEY` | 你的 DeepSeek API key（你本機已有，見下方） | 模型對話 + `/search` |
| `DISCORD_TZ`（選用） | 例如 `Asia/Taipei` | `/time` 指令的時區 |

你本機的 `DEEPSEEK_API_KEY` 就是環境變數裡那個 `sk-9c6e...`（或看 `~/.dsh/.credentials.yaml`）。

## 選項 A：Railway（推薦，無休眠問題）

1. 把這個資料夾的內容放進一個 Git repo（例如 GitHub）。
2. 到 [railway.app](https://railway.app) → New Project → **Deploy from GitHub repo**。
3. Railway 會自動偵測 `Dockerfile`。
4. 到專案的 **Variables** 加入上述環境變數。
5. 到專案的 **Volumes**：建立一個 volume，**掛載路徑填 `/data`**（很重要，session 記憶才不會重啟就消失）。
6. 部署完成後看 **Deployments → 日誌**，應該會看到：
   `[discord-bridge] connected as @deepsseek …` 與 `registered 13 slash commands …`
7. 去 Discord 頻道輸入 `/` 確認選單。

Railway 免費額度（trial credit）用完後需付費方案（約 US$5/月），bot 才能 24/7 跑。

## 選項 B：Render

1. 把資料夾推上 GitHub。
2. 到 [render.com](https://render.com) → **New → Blueprint**，選那個 repo。它會讀取 `render.yaml`。
3. 在 dashboard 填環境變數，並確認 **Disk**（`/data`，1GB）有建立。
4. 部署後看日誌確認連線。

⚠️ **Render 免費層的限制**：免費 worker 在 ~15 分鐘沒有活動後會休眠，bot 會斷線。要 24/7 需要付費方案（starter 以上），或改用 Railway。

## 本機驗證（可選，不需雲端）

想先在本地確認 profile 能正常 boot（不連 Discord）：

```powershell
$env:DSH_HOME = "C:\path\to\discord-deploy\.test-dsh"   # 已建好測試結構
node "C:\Users\余崑銘\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js" --profile discord
```

沒有 token 時會印 `[discord-bridge] no Discord token … Bridge disabled.`，這代表 profile 完全正常。

## 檔案清單

```
discord-deploy/
├── Dockerfile              # Node 24 + dsh + discord profile
├── render.yaml             # Render Blueprint（worker + disk）
├── .dockerignore
└── profiles/discord/
    ├── package.json        # bundles: @deepseek-ai/dsh-base
    ├── cordis.yml          # profile root（空，由 patch 組成）
    ├── cordis.patch.yml    # persona + discord-bridge row
    └── discord-bridge/
        └── index.mjs       # bridge 本體（與本機版相同）
```
