# 免费试用的中转

别人打开无涯，不填 key 就能用。你的 key 存在 Cloudflare 的加密变量里，不会出现在网页中。不需要绑卡，两边都用免费额度。

[![部署到 Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zmy1260222041/wuya/tree/main/worker/free)

## 部署

先确认 GitHub 上的 `wuya` 仓库是公开的，`main` 分支里有 `worker/free`，连同里面点开头的 `.dev.vars.example`（电脑上默认看不见这种文件）。

1. 在[智谱开放平台](https://bigmodel.cn/usercenter/proj-mgmt/apikeys)注册，新建一个 API key。先不弄也行，下一步填 `none`，只用 Cloudflare 自带的模型。
2. 点上面的按钮，登录 Cloudflare 和 GitHub，把 key 粘贴到 `ZHIPU_KEY` 一栏。`LOG_KEY` 填一个你自己想的密码，至少 10 个字符，看操作日志用；不想记就填 `none`。`ALLOW_ORIGIN` 填网页的地址，只要 `https://` 加域名。点部署。
3. 部署完会给一个 `https://wuya-free.….workers.dev` 地址，打开能看到“在运行”。填了 key 的，“智谱”一项应该是“已配置”；“允许的网页”应该是你的网址。都对了，再照 `src/free.js` 里的样子，把“网页的地址 → 这个地址”填进去，重新上传网页。

部署时会在你的 GitHub 里另外生成一个仓库（默认叫 `wuya-free`），中转只跟着它走。以后更新中转，把这个文件夹里的文件整个传到那个仓库，它会自动重新部署。

以后换 key：Cloudflare 后台 → 这个 Worker → 设置 → 变量和机密，改 `ZHIPU_KEY`。想马上停一下：在同一处加 `PER_DAY`，填 `0`，看图和听写都会停。彻底停掉：把 `FREE_URL` 改回空的，再删掉这个 Worker。

## 看操作日志

打开中转地址加 `/log`，例如 `https://wuya-free.….workers.dev/log`，填你设的密码。能看到每天来了几人，其中几人动了笔、开了对话、回应了导师；点开一次来访，是他一步一步做了什么、等了模型多久、哪里出了错。每分钟自动更新。

部署时没设密码的：Cloudflare 后台 → 这个 Worker → 设置 → 变量和机密 → 添加，类型选“密钥”，名称 `LOG_KEY`，值是你想的密码，点部署。没有密码就没人看得到，所以那时什么都不记。

- **只记操作**：动作名、次数、用时、出错的种类，加上哪种设备、从主屏幕还是浏览器打开。画面、写的字、说的话、画板名、API key 都不记。答得对不对也不记：导师换问法、一问结束这些能反推出对错的，也都不记。中转只认 `rules.js` 里 `ACTS` 那张单子，单子以外的存不进去。
- **不知道是谁**：只显示“访客 3”，靠那台设备的随机编号认出是同一位。清掉浏览器数据、换设备就算新的一位。
- **他知道，也能关**：第一次打开会写明；设置最下面有开关，关掉后不再记，以前记下的也删掉。
- 留 30 天，到期自动删。每天最多收 4000 批（正常用大约够一百多人），满了就不再记，不影响画画和看图。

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
| `LOG_PER_DAY` | 4000 | 每天最多收多少批操作日志。免费计划别超过 8000：每批约写 7～10 行，Cloudflare 每天只能写 10 万行，写满了连看图和听写也会停 |

都在世界时零点（北京时间早上 8 点）恢复。没答成的不算次数（每人每天最多退 20 次，全站 200 次），中途取消的算一次。

## 要知道的

- 只用 Cloudflare 自带的模型时，全站一天大约能看一两百次图。
- 智谱的免费模型不承诺稳定，忙的时候会拒绝，价格和规则也可能变。用的人多了，换成付费的模型：在后台加变量 `ZHIPU_MODEL`。那样每次看图都要花钱，先把 `PER_DAY` 调到你能接受的数。
- 看图的内容会发给智谱和 Cloudflare，录音只发给 Cloudflare，转成的文字会和画面一起发给看图的模型。中转自己不存画面、文字和录音。它存两样：当天的次数，过了零点就删；设了密码的话，还有上面说的操作日志。网络地址只用来数次数，打乱后才记，当天就删。Cloudflare 的请求日志关掉了，要查原因时在后台打开实时日志。
- 有的地区打不开 `workers.dev`。给 Worker 绑一个自己的域名，再把 `FREE_URL` 换成它。

在本机检查（两家模型都是假的，需要另装 miniflare 4）：

```bash
MINIFLARE=装了它的目录 node test/free-worker.mjs
```

```bash
MINIFLARE=装了它的目录 node test/free-log.mjs
```
