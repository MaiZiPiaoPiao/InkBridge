<p align="center"><img src="docs/Inkbridge.png" alt="墨桥·InkBridge" width="280"></p>

# 墨桥·InkBridge

Zotero PDF 阅读器里的中英学术互译：选中即译、单词查词、带公式的截图翻译、英文发音、论文总结。模型运行在你自己的电脑或服务器上，插件不调用任何在线服务。

![截图翻译示例：左侧为 PDF 原文，右侧面板识别出原文并译成中文，公式保留为 LaTeX 渲染](docs/illustration.png)

## 组成

插件只负责界面。提示词、翻译方向、长度控制、查词规则、截图预处理都在后端（`tools/`），由 `tools/serve.py` 一次启动，对外提供两个端口：

| 端口 | 功能                                   | 使用的模型 / 数据                         |
| ---- | -------------------------------------- | ----------------------------------------- |
| 8001 | 文本翻译、论文总结                     | [Hy-MT2-7B](https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT2-7B)（vLLM） |
|      | 截图识别（识别后再交给文本翻译）       | [PaddleOCR-VL-1.6](https://modelscope.cn/models/PaddlePaddle/PaddleOCR-VL-1.6)（vLLM） |
| 8002 | 发音                                   | [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M)（GPU） |
|      | 英文查词、中文词反查英文               | [ECDICT](https://github.com/skywind3000/ECDICT)（约 77 万词条） |

- **查词与翻译**：选中单词、不超过 4 个词的短语、或 1–8 个汉字时，先查词典；查不到再交给文本翻译。
- **翻译方向**：只要原文含有汉字就译成英文，否则译成中文。
- **显存**：全部服务可以放在一张 24 GB 显卡上。在 RTX 4090 上实测，FP8 版翻译模型权重 7.5 GiB、截图识别 1.9 GiB、Kokoro 不到 1 GiB。bf16 版翻译模型的权重是 14 GiB，单卡要把参数调紧，见[显存](#显存)。

## 安装插件

1. 从 [Releases](https://github.com/MaiZiPiaoPiao/InkBridge/releases/latest) 下载 `inkbridge.xpi`，或在仓库根目录运行 `python3 tools/build_xpi.py` 自行打包（生成 `dist/inkbridge.xpi`）。
2. 在 Zotero「工具 → 插件」中，点齿轮菜单 →「从文件安装插件」，选择 `inkbridge.xpi`，然后重启 Zotero。之后 Zotero 会自动更新插件。
3. 按下文部署后端，再到 Zotero「设置 → 墨桥·InkBridge」中填写两个地址：「翻译」填 `<服务器 IP>:8001`，「发音与查词」填 `<服务器 IP>:8002`，然后点「测试连接」。

需要 Zotero 8 / 9 / 10 / 11。

## 部署后端

以下步骤在 Linux + NVIDIA 显卡上测试通过。所有服务共用一个 conda 环境。

### 1. 安装依赖

```bash
conda create -n vllm python=3.12 -y && conda activate vllm
pip install uv && uv pip install vllm --torch-backend=auto
pip install kokoro
```

Kokoro 的英文分词依赖 spaCy 的 `en_core_web_sm` 模型。首次启动时它会尝试从 GitHub 下载；服务器连不上 GitHub 时，从 Hugging Face 下载后手动安装：

```bash
HF_ENDPOINT=https://hf-mirror.com hf download spacy/en_core_web_sm \
    en_core_web_sm-any-py3-none-any.whl --local-dir /tmp/spacy_model
cd /tmp/spacy_model
# pip 要求文件名带版本号，版本号见 wheel 内 METADATA 的 Version 字段（如 3.7.1）
cp en_core_web_sm-any-py3-none-any.whl en_core_web_sm-3.7.1-py3-none-any.whl
pip install --no-deps en_core_web_sm-3.7.1-py3-none-any.whl   # --no-deps：不改动已装的 spaCy
python -c "import spacy; spacy.load('en_core_web_sm'); print('ok')"
```

### 2. 下载模型

模型默认放在仓库下的 `models/` 目录（已在 `.gitignore` 中），也可以用 `--models` 指定其他目录：

```
models/
├── Hy-MT2-7B/          或 Hy-MT2-7B-FP8/（二选一或都下载）
├── PaddleOCR-VL-1.6/
├── Kokoro-82M/         config.json、kokoro-v1_0.pth、voices/af_heart.pt、voices/bf_emma.pt
└── ecdict.db
```

```bash
cd <仓库目录>
pip install modelscope

# 文本翻译：bf16 版约 15 GB；FP8 版约 8 GB，显存更省，速度更快
modelscope download --model Tencent-Hunyuan/Hy-MT2-7B --local_dir models/Hy-MT2-7B
modelscope download --model Tencent-Hunyuan/Hy-MT2-7B-FP8 --local_dir models/Hy-MT2-7B-FP8

# 截图识别（约 1.9 GB）
modelscope download --model PaddlePaddle/PaddleOCR-VL-1.6 --local_dir models/PaddleOCR-VL-1.6

# 发音（美音 af_heart、英音 bf_emma）
hf download hexgrad/Kokoro-82M config.json kokoro-v1_0.pth voices/af_heart.pt voices/bf_emma.pt \
    --local-dir models/Kokoro-82M

# 词典：自动下载 ECDICT 并生成，只依赖 Python 标准库；已有 ecdict.csv 时加 --csv ecdict.csv 跳过下载
python3 tools/build_ecdict.py models/ecdict.db
```

国内网络可在 `hf download` 前加 `HF_ENDPOINT=https://hf-mirror.com`。

### 3. 启动

```bash
conda activate vllm
python tools/serve.py --gpu 0                                   # bf16 版
python tools/serve.py --gpu 0 --mt-dir models/Hy-MT2-7B-FP8     # FP8 版
```

依次启动翻译模型、截图识别、发音和网关，每个就绪后再启动下一个，全部就绪约需 3 分钟。Ctrl+C（或向 `serve.py` 发送 SIGTERM）关闭全部服务；任何一个服务异常退出时，其余服务也会一并关闭。

常用参数（`python tools/serve.py -h` 查看全部）：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--gpu` | `0` | 使用的显卡；可用 `--mt-gpu`、`--ocr-gpu`、`--tts-gpu` 把服务分到不同显卡 |
| `--mt-dir` | `models/Hy-MT2-7B` | 翻译模型目录 |
| `--mt-util` / `--ocr-util` | `0.68` / `0.20` | 两个 vLLM 的 `--gpu-memory-utilization` |
| `--mt-max-len` | `4096` | 翻译模型的上下文长度。论文总结需要较长的上下文，显存允许时建议 `8192`（Hy-MT2 的上限） |
| `--skip` | 无 | 跳过部分服务，如 `--skip ocr,tts` |
| `--mt-eager` / `--ocr-eager` | 关 | 对应模型关闭 CUDA 图（`--enforce-eager`）。默认开启以加快解码，启动失败时再加上 |
| `--host` | `0.0.0.0` | 网关监听地址；只在本机使用时改为 `127.0.0.1` |
| `--no-log-text` | 关 | 访问日志不记录翻译文本 |

服务器连不上 Hugging Face 时，启动前设置 `HF_HUB_OFFLINE=1`。

### 日志

`logs/` 下只有两个文件，每次启动 `serve.py` 都会先清空上一次的日志：

- `server.log`：启动器和全部服务的输出，每行带 `[launcher]`、`[mt]`、`[ocr]`、`[tts]`、`[gateway]` 前缀。启动失败时，启动器会把最近的错误行打印到控制台。
- `access.log`：每次请求一行 JSON，包含路径、耗时，以及原文和译文。

### 显存

两个 vLLM 的 `--gpu-memory-utilization` 都按整张卡的显存计算。这个比例不是硬上限，vLLM 运行时会略微超出（实测翻译模型超出约 0.5 GiB），所以两者之和加上 Kokoro（约 1 GiB）之外，还要再留出 1 GiB 以上的余量，否则会在运行中途显存不足。以 24 GB 显卡为例：

- **FP8 版**：默认参数即可，翻译模型的 KV 缓存约 7 GiB，可以把 `--mt-max-len` 提高到 8192。
- **bf16 版**：权重占 14 GiB，默认的 0.68 只给 KV 缓存留出约 1.5 GiB，所以 `--mt-max-len` 保持 4096。显存不够时，可以把截图识别和发音放到另一张卡：`--ocr-gpu 1 --tts-gpu 1`。

截图识别的权重 1.9 GiB，加上视觉编码器的激活和 CUDA 图，共需要约 3.6 GiB，`--ocr-util` 不要低于 0.18（24 GB 显卡）。默认的 0.20 还会留出约 1.1 GiB KV 缓存（约 6 万 token），单次识别最多只用 5400 token 左右。

## 远程访问

网关默认监听 `0.0.0.0`，同一局域网内的电脑直接在设置页填写 `<服务器局域网 IP>:8001` 和 `:8002` 即可。注意：服务没有密码，同一局域网内的任何人都能使用。模型等后端服务固定只监听 `127.0.0.1`，不会暴露出去。

**不在同一局域网（推荐 Tailscale）**：[Tailscale](https://tailscale.com) 把你的设备连成一个加密的私有网络，只有登录同一账号的设备才能互相访问，不需要公网 IP，也不用在路由器上做端口映射。

1. 两台电脑都[安装 Tailscale](https://tailscale.com/download)，并用同一个账号登录。
2. 在服务器上用 `--host 127.0.0.1` 启动 `serve.py`（只让 Tailscale 访问，局域网访问不到），然后开启转发：

   ```bash
   sudo tailscale up
   tailscale ip -4      # 本机的 Tailscale IP，形如 100.x.y.z
   sudo tailscale serve --bg --tcp 8001 tcp://127.0.0.1:8001
   sudo tailscale serve --bg --tcp 8002 tcp://127.0.0.1:8002
   ```

   用 `tailscale serve status` 查看转发，`sudo tailscale serve reset` 清除全部转发。
3. 在另一台电脑的设置页填写 `100.x.y.z:8001` 和 `100.x.y.z:8002`。

如果开着 Clash / Mihomo 等代理软件的 TUN 或 fake-ip 模式，`tailscale up` 可能一直卡住。解决方法：把 `+.tailscale.com`、`+.tailscale.io`、`+.ts.net` 加入 `dns.fake-ip-filter`，把 `100.64.0.0/10` 加入 `tun.route-exclude-address`。两台电脑都开着代理时，两边都要这样设置。

## 使用

打开 PDF，在右侧条目面板中找到「墨桥·InkBridge」。

- **选中翻译**：在 PDF 中选中文字即自动翻译；也可以在面板底部的输入框中输入。含有汉字的内容会译成英文。
- **手动翻译与跨页合并**：关闭 `自动` 开关后，选中的文字先放进输入框，按 F 再翻译。再打开 `合并` 开关，可以依次选中上一页末尾和下一页开头，合并后一起翻译；行尾断词（如 `compu-` + `tation`）会自动拼回。
- **截图翻译**：截图后点击输入框按 Ctrl+V，或把图片拖进面板。先识别原文（逐行识别后按位置合并成段落，公式为 LaTeX，行间公式带编号；表格只保留文字，不保留结构），再按上面的规则翻译。
- **发音**：词典卡片中单词旁的「英 🔊」「美 🔊」播放单词发音；翻译卡片底部的「朗读」朗读卡片中的英文，再次点击停止。
- **论文总结**：在输入框输入 `/summary`，总结当前打开的论文。论文超出模型上下文时，会省略正文中间部分和部分参考文献，并在卡片顶部提示。
- **记录**：插件中的翻译记录、截图、音频都只保存在内存中，关闭 Zotero 后不保留。后端的 `access.log` 默认会记录翻译的原文和译文，不需要时用 `--no-log-text` 启动。

## 开发

- **翻译参数**：提示词、采样参数、长度上限等在 `tools/pipeline.py`，查词规则在 `tools/dictionary.py`。修改后重启 `serve.py` 即可，不需要重新打包插件。
- **后端接口**（`tools/gateway.py`）：
  - 8001 端口：`POST /translate {"text"}`、`POST /ocr {"image": "data:image/...;base64,..."}`、`POST /summarize {"text", "title"}`。返回 SSE 事件流，事件格式见 `tools/pipeline.py` 开头的说明。`GET /health` 返回模型名和上下文长度。
  - 8002 端口：`GET /dict?q=...`（不需要查词时返回 `{"kind": "none"}`）、`GET /tts?text=...&accent=us|uk`、`GET /health`。
- **直接加载源码**：在 Zotero 配置目录的 `extensions` 文件夹中新建文件 `inkbridge@maipeng.com`（没有扩展名），内容为 `<仓库目录>/zotero-plugin` 的绝对路径，然后重启 Zotero。修改没有生效时，用 `-purgecaches` 参数启动 Zotero。
- **发布新版本**：修改 `zotero-plugin/manifest.json` 中的 `version`，运行 `python3 tools/build_xpi.py`；在 GitHub 新建 tag 为 `v<版本号>`（如 `v1.2.0`）的 Release，上传 `dist/` 中的 `inkbridge.xpi` 和 `update.json`。Zotero 通过最新 Release 中的 `update.json` 检查更新，所以 tag 格式和文件名都不能改。

## 许可

本项目采用 [MIT](LICENSE) 许可。第三方组件：

- [KaTeX](https://katex.org/)：MIT，见 `zotero-plugin/chrome/content/lib/KATEX_LICENSE`
- [ECDICT](https://github.com/skywind3000/ECDICT)：MIT
- [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M)、[kokoro](https://github.com/hexgrad/kokoro)：Apache-2.0
- [Hy-MT2](https://github.com/Tencent-Hunyuan/Hy-MT2)：遵循腾讯混元的许可协议
- [PaddleOCR-VL](https://github.com/PaddlePaddle/PaddleOCR)：Apache-2.0

模型权重和词典数据都不包含在本仓库中。
