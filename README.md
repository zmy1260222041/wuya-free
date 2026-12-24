# 免费试用的中转

别人打开无涯，不填 key 就能用。你的 key 存在 Cloudflare 的加密变量里，不会出现在网页中。不需要绑卡，两边都用免费额度。

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmy1260222041/wuya/tree/main/worker/free)

## 部署

先确认 GitHub 上的 `wuya` 仓库是公开的，`main` 分支里有 `worker/free`，连同里面点开头的 `.dev.vars.example`（电脑上默认看不见这种文件）。

1. 在[智谱开放平台](https://bigmodel.cn/usercenter/proj-mgmt/apikeys)注册，新建一个 API key。先不弄也行，下一步填 `none`，只用 Cloudflare 自带的模型。
2. 点上面的按钮，登录 Cloudflare 和 GitHub，把 key 粘贴到 `ZHIPU_KEY` 一栏。`ALLOW_ORIGIN` 填网页的地址，只要 `https://` 加域名。点部署。
3. 部署完会给一个 `https://wuya-free.….workers.dev` 地址，打开能看到“在运行”。填了 key 的，“智谱”一项应该是“已配置”；“允许的网页”应该是你的网址。都对了，再把这个地址填进 `src/free.js` 的 `FREE_URL`，重新上传网页。

部署时会在你的 GitHub 里另外生成一个仓库（默认叫 `wuya-free`），中转只跟着它走。以后更新中转，把新的 `index.js`、`rules.js` 传到那个仓库，它会自动重新部署。

以后换 key：Cloudflare 后台 → 这个 Worker → 设置 → 变量和机密，改 `ZHIPU_KEY`。想马上停一下：在同一处加 `PER_DAY`，填 `0`，看图和听写都会停。彻底停掉：把 `FREE_URL` 改回空的，再删掉这个 Worker。

## 它做什么

看图先用智谱免费的 GLM-4.6V-Flash。它忙、超时或没配 key 时，换成 Cloudflare 自带的 Gemma 4。听写用 Cloudflare 自带的 Whisper。

只收 `ALLOW_ORIGIN` 里的网页发来的请求。用哪个模型、回答多长、最多几张图，都由中转定死，并在前面加一句“只做学习导师”。来路检查只挡得住别的网页，挡不住会写脚本的人，所以还有每天的上限。要改，在 Cloudflare 后台 → 这个 Worker → 设置 → 变量和机密里添加，类型选“文本”；填 `0` 就是停掉那一项。`ALLOW_ORIGIN` 例外，要改 `wuya-free` 仓库里的 `wrangler.jsonc`，在后台改的下次部署会被改回去。

| 变量 | 默认 | 意思 |
|---|---|---|
| `PER_PERSON` | 60，没配智谱 key 时 30 | 每台设备每天几次 |
| `PER_NETWORK` | 300 | 同一个网络每天几次 |
| `PER_DAY` | 2000 | 全站每天几次 |
| `NEURONS` | 9000 | 每天最多用多少 Cloudflare 的模型额度。免费的一共 10000，不超过就不收费 |
| `TALK_SECONDS` | 900 | 每台设备每天听写多少秒 |

都在世界时零点（北京时间早上 8 点）恢复。没答成的不算次数（每人每天最多退 20 次，全站 200 次），中途取消的算一次。

## 要知道的

- 只用 Cloudflare 自带的模型时，全站一天大约能看一两百次图。
- 智谱的免费模型不承诺稳定，忙的时候会拒绝，价格和规则也可能变。用的人多了，换成付费的模型：在后台加变量 `ZHIPU_MODEL`。那样每次看图都要花钱，先把 `PER_DAY` 调到你能接受的数。
- 看图的内容会发给智谱和 Cloudflare，录音只发给 Cloudflare，转成的文字会和画面一起发给看图的模型。中转自己不存画面、文字和录音；只记当天的次数，网络地址打乱后才记，过了零点就删。请求日志也关掉了，要查原因时在后台打开实时日志。
- 有的地区打不开 `workers.dev`。给 Worker 绑一个自己的域名，再把 `FREE_URL` 换成它。

在本机检查（两家模型都是假的，需要另装 miniflare 4）：

```bash
MINIFLARE=装了它的目录 node test/free-worker.mjs
```
