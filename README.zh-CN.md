<h1 align="center">
  <img src="docs/spectro-pro-icon.svg" width="88" height="88" alt=""><br>
  Spectro Pro
</h1>

<p align="center"><strong>让声音实时可见</strong></p>

<p align="center">
  <a href="https://jeoitim.github.io/spectro-pro/">打开 Spectro Pro</a> ·
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://github.com/Jeoitim/spectro-pro/actions/workflows/deploy-pages.yml"><img src="https://github.com/Jeoitim/spectro-pro/actions/workflows/deploy-pages.yml/badge.svg" alt="部署到 GitHub Pages"></a>
</p>

![Spectro Pro 的波形、宽带语谱图、播放列表和声学概览](docs/spectro-pro.png)

*语谱图上叠加了基频、共振峰和音强曲线。右侧的声学概览显示播放头所在时刻的 FFT 频谱、LPC 包络和共振峰读数。*

Spectro Pro 是一个现代、实时、易用的浏览器声学可视化工具。它在
[calebj0seph/spectro](https://github.com/calebj0seph/spectro) 的 WebAudio、
后台 FFT 和 WebGL 渲染基础上，增加面向语音观察的实时分析与交互界面。

当前版本定位为视觉与教学工具，不以替代 Praat 或提供研究级测量为目标。

## 功能

-   麦克风实时输入或播放本地音频
-   波形与语谱上下对齐显示，可分别隐藏并拖动分隔条调整高度
-   波形与语谱独立主题，含 Aurora 与 Praat 配色；整体界面支持深浅色切换
-   宽带语谱：5 ms 有效分析窗，显示 F0、LPC 共振峰和音强曲线
-   窄带语谱：30 ms 有效分析窗，显示谐波及按同一频率坐标绘制的声学曲线
-   YIN、窗函数校正自相关两种 F0 算法
-   按 Praat 定义换算的 dB SPL 参考读数
-   实时 F0、F1–F3、音强读数和会话统计
-   鼠标与触摸时间/频率取值、缩放、历史回看与配色主题
-   移动端支持轻触定位并保留十字坐标、单指拖选音频片段、双指拖动平移视图
-   可调 15–60 FPS 或无限制帧率、50%–200% 内部渲染分辨率和可选毛玻璃效果
-   精确、均衡、流畅三级实时分析精度；空格播放/暂停、方向键快速定位
-   导出当前语谱画面为 PNG
-   所有分析都在浏览器本地完成，音频不会上传

## 语谱颜色基准

在「设置 → 语谱图」中，实时录音固定使用数字满幅基准。文件和已结束的录音默认按可见时间、频率范围内预加重后的频谱峰值定色。切换为「固定数字满幅（dBFS）」后，平移、缩放或比较不同文件时使用同一基准。

选择「整段录音频谱峰值」可比较同一录音的不同片段。系统在当前显示频带内，取整段录音预加重后的频谱最大值，平移或缩放时间轴时保持基准不变。长录音需先扩选一个片段，首次使用时系统在后台分块扫描整段录音，缓存各频点的峰值。调整显示频带或预加重可复用扫描结果。

固定模式补偿窗函数增益和 FFT 补零，以落在 FFT 频点中心的满幅正弦波作为 0 dBFS 参考。比较数字电平时请使用相同的分析设置，将显示增益、预加重和动态压缩设为 0。窗函数和频率插值会影响峰值。颜色表示频谱幅度，不能直接读作波形 RMS 或校准声压级。

## 频谱与共振峰

声学概览的 F1、F2 等轨迹读数跟随主图。当前时刻没有对应的可见点时，卡片显示「—」。共振峰绘制动态范围、显示条数、频率范围和图层开关都会影响这些读数。

打开 **声学概览**，在共振峰卡片下展开 **频谱与共振峰**。导入文件后，拖动主图上的蓝色时刻线手柄或面板内的时间滑杆，可以逐帧查看频谱。拖动会暂停播放并清除选区。使用麦克风时，面板显示最近一个完整的分析窗。

- 点击图例可以分别切换 FFT 频谱、LPC 包络和共振峰标记。悬停或轻触图表可查看频率和相对幅度。点击下方的峰值卡片可读取对应带宽。
- 使用加减按钮缩放频段，放大后拖动滑杆平移。点击频率范围即可还原。频谱上限跟随语谱显示频率上限（最高 20 kHz），且不会超过 FFT 的实际频带；启用 LPC 时还受共振峰上限约束。
- 面板默认使用 30 ms 有效高斯窗、10 阶 Burg LPC、5500 Hz 上限和 50 Hz 预加重起点。调整面板参数只重算当前帧。原有轨迹卡片沿用全局设置和缓存帧，读数可能略有不同。
- FFT 和 LPC 使用同一段重采样、预加重并加窗的信号。包络和峰值使用同一次 Burg 拟合，增益由预测残差估算。两条曲线共用全频段的帧内最高值作为 0 dB，适合比较频谱形状，不能用来比较不同帧的绝对响度。
- **数字满刻度（dBFS）**使用固定参考，经过窗函数相干增益校正的单边 FFT 峰值幅度；落在 FFT 频点中心的满幅正弦波读数为 0 dBFS。默认关闭 LPC 和预加重，保留原始采样率下至奈奎斯特频率的全部频带。可在分析参数中分别开启；开启 LPC 后频带受共振峰上限限制，开启预加重后显示滤波后的幅度。跨帧比较请使用同样的参数。这不是噪声功率谱密度或校准声压级。
- 面板同时显示未经预加重的原始帧 RMS（dBFS）。低于 −55 dBFS 时提示 LPC 共振峰可能来自底噪；该经验阈值不代表有声判定或信噪比。

## 录音质量检测

录音时，波形上方的电平条显示最近 300 毫秒的 RMS，白线标出最近 1.5 秒的最高峰值。点按电平条可查看 Peak（最近 300 毫秒）和 Hold（最近 1.5 秒）。峰值达到 −3 dBFS 时亮黄灯，采样绝对值达到 0.999 时亮红灯。显示增益和缩放不影响判断。

在 **设置 → 波形 → 显示录音电平** 中可隐藏整条电平表。文件模式的 **显示波形电平** 独立控制可见范围内的 Peak、RMS 和削波提示。

点击左上角 **Spectro Pro** 标志，在关于页选择 **录音质量检测**。先停止播放或录音，再点击 **开始检测** 并允许麦克风访问。准备 3 秒后依次保持安静 10 秒、平稳发 /a/ 音 5 秒、由轻到响发声 6 秒、发 /s/ 音 4 秒，最后交替说话和停顿 8 秒。检测音频仅在本机临时使用，关闭页面或取消检测会释放麦克风。

报告包含安静段 RMS、噪声功率谱、估计信噪比、全程峰值和削波比例。信噪比用元音功率扣除安静段功率后与安静段功率之比估算。样本绝对值达到 0.999 即计入削波比例。工频峰值和停顿时的噪声门迹象仅为线索。浏览器报告的音轨参数可能与请求值不同，关闭语音增强也不能排除设备内部的音频处理。

## 导入录音与扩选

长录音会先显示完整波形。请在波形或语谱图区拖选片段，点击 **扩选**。界面会显示可分析的时长和已选时长。范围仍过大时，可以继续拖选和扩选。点击 **返回** 回到上一级，点击 **全部** 查看整段波形。

在 48 kHz 采样率且 WebGL 纹理尺寸上限至少为 8192 的设备上，宽带一次可分析 61 秒，窄带为 180 秒。自定义窗长和设备限制会改变可分析时长。扩选保留原始分析帧移，仅计算当前视野及边缘所需的上下文。完整的单声道波形仍需占用内存。

-   16、24、32 位整数 PCM WAV 以原采样率分块读取（8–96 kHz），支持扩展 WAV 和 32 位容器中的 24 位 PCM。
-   M4A 优先由浏览器解码。AAC 支持取决于浏览器。浏览器解码失败时，内置的 [ALAC 解码器](https://www.npmjs.com/package/@mgz-dev/alac) 可处理 16、24 位单声道和双声道 Apple Lossless（8–96 kHz）。
-   MP3、浮点 WAV、FLAC 等其他格式使用浏览器解码，采样率可能转换为音频上下文的采样率。所有解码都在本地完成。

## 选择麦克风

点击顶部「麦克风」右侧的箭头，选择输入设备或「跟随浏览器默认设置」。首次使用时，如果列表中没有设备名称，点击「授权并查看麦克风列表」并允许访问。列出设备后会立即释放麦克风，点击左侧主按钮才会开始录音。

选择会保存在当前浏览器中，录音质量检测也会使用所选设备。录音期间如需更换设备，请先停止录音。检测到麦克风断开时，应用会停止录音并将已采集的声音保留在播放列表中。指定设备不可用时，请重新连接或手动选择其他设备。

## 宽带与窄带

模式参数参考 Praat 文档：

-   **宽带**使用 5 ms 有效窗，对应约 260 Hz 带宽。时间分辨率较高，适合观察音节边界和共振峰运动。
-   **窄带**使用 30 ms 有效窗，对应约 43 Hz 带宽。频率分辨率较高，适合观察谐波；F0 在此模式中使用语谱图的频率坐标，可直接检查它与第一谐波的位置。

实际 FFT 使用不小于有效窗的最小二次幂并进行零填充。默认使用 Gaussian 窗，
也可以选择 Rectangular、Hamming、Bartlett、Welch、Hanning 或自定义窗长。

## 关于 dB SPL

Praat 将声音强度定义为：

```text
10 log10(mean(p²) / (2×10⁻⁵ Pa)²)
```

浏览器麦克风提供的是归一化、无统一物理校准的样本。Spectro Pro 默认沿用
Praat Sound 的计算约定，将 `1.0` 样本单位视为 `1 Pa`。因此曲线内部换算与
Praat 公式一致，但未经声级计和麦克风标定时，绝对 dB SPL 只可作相对参考。

## 开发

推荐使用与本项目本地验证及 GitHub Actions 一致的 **Node.js 24**。

```bash
npm ci
npm start
```

本地页面默认为 `http://localhost:9000`。

类型检查与生产构建：

```bash
npm run type-check
npm run build
```

## 部署

Spectro Pro 的分析、播放和 WebGL 绘制全部在浏览器完成，没有后端、数据库或
服务端运行时依赖。生产构建输出为 `dist`，其中资源使用相对路径，因此可以部署
到域名根目录或 GitHub Pages 的 `/spectro-pro/` 子路径。麦克风功能需要平台提供
HTTPS；下列 Pages 平台均满足这一要求。

| 平台             | 适合程度 | 推荐用途                          | 构建配置                                                                                          |
| ---------------- | -------- | --------------------------------- | ------------------------------------------------------------------------------------------------- |
| GitHub Pages     | 很适合   | 与源码、Action 集成的公开演示站   | Action 自动执行 `npm ci`、检查、测试和构建，再发布 `dist`                                         |
| Cloudflare Pages | 很适合   | 独立域名、预览部署和全球静态分发  | Build command: `npm run build`; Output directory: `dist`; Node.js: `24`                           |
| EdgeOne Pages    | 适合     | 希望增加另一套 Pages/CDN 发布入口 | Framework preset: Custom; Build command: `npm run build`; Output directory: `dist`; Node.js: `24` |

### GitHub Pages

仓库包含 [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml)。
它会在每次推送 `master` 后执行类型检查、合成声学测试和生产构建，通过后发布
`dist`；也可以在 Actions 页面手动运行。

首次使用时，需要在仓库 **Settings → Pages → Build and deployment** 中将
**Source** 设为 **GitHub Actions**。之后站点地址通常为：

```text
https://jeoitim.github.io/spectro-pro/
```

### Cloudflare Pages

在 Cloudflare Dashboard 的 **Workers & Pages** 中导入本 GitHub 仓库，并设置：

```text
Production branch: master
Framework preset: None
Build command: npm run build
Build output directory: dist
Root directory: /
Node.js version: 24
```

该项目不使用前端路由，不需要额外 SPA rewrite、Pages Functions 或环境变量。
Cloudflare Pages 会为 `master` 创建生产部署，并可为其他分支或 Pull Request 创建
预览部署。

### EdgeOne Pages

在 EdgeOne Pages 中导入 GitHub 仓库，启用 Auto Deploy，并设置：

```text
Production branch: master
Framework preset: Custom
Install command: npm ci
Build command: npm run build
Output directory: dist
Root directory: /
Node.js version: 24
```

不要直接采用 React preset 默认的 `build` 输出目录：Spectro Pro 使用自定义
Webpack 配置，实际产物位于 `dist`。当前没有客户端路由，也不需要 catch-all
规则；以后若加入路径路由，再配置所有未知路径回退到 `index.html`。

## 算法说明

完整的算法、公式、参数、数据流、渲染过程、已知限制和源码入口见
[《可视化与声学分析算法》](docs/algorithm.zh-CN.md)。

-   语谱：可选分析窗、零填充 FFT、Web Worker 计算、WebGL 绘制；默认 Gaussian 窗
-   F0：分析前执行低通 FIR 抗混叠降采样并去除局部直流。YIN 使用差分函数、
    累积均值归一化与抛物线插值；自相关模式使用 Hanning 窗，并以窗函数自身的
    自相关校正边缘衰减，再对候选峰插值和轻微偏好高频候选。默认有声范围
    75–500 Hz，最终由可调周期性阈值判断有声/无声
-   实时声学层：录音分析保留一个共振峰半窗（默认约 25 ms）的必要延迟，使
    Gaussian 分析窗两侧都有真实样本；语谱纹理、F0/音强和共振峰采用独立缓存，
    参数变化只更新受影响的声学层
-   渲染：画面静止时跳过 WebGL 绘制，实时帧率和内部渲染分辨率可在“性能”
    设置中调整；遇到 GPU 占用高或滚动卡顿时可适当降低二者，并可关闭毛玻璃
-   实时计算开关：关闭 F0、共振峰或音强显示时，Worker 同时跳过对应分析链路；
    其中共振峰包含重采样、Burg LPC 和矩阵求根，关闭后通常能释放最多计算资源
-   实时分析精度：“均衡”将 F0 降为二分之一、共振峰降为四分之一；“流畅”
    还会让 F0 隔批、共振峰每四批计算，批内分别降为四分之一和八分之一，并在
    间隔中复用最近结果。单帧公式、语谱更新频率和离线音频精度不变
-   共振峰：整段声音先按 Praat 方式重采样至 `2 × formant ceiling`，包括 FFT
    抗混叠和深度 50 sinc 插值；随后整段执行 50 Hz 预加重，以 25 ms 有效
    Gaussian 窗居中分帧，运行 Childers Burg LPC、伴随矩阵特征值求根和 Newton
    残差校验。默认 10 个极点、5 条共振峰，并保留每条带宽和帧强度
-   音强：先减去分析窗内平均声压，再用物理时长 `6.4 / pitchFloor`、有效时长
    `3.2 / pitchFloor` 的 Kaiser-20 窗居中加权平方声压，最后相对
    `2×10⁻⁵ Pa` 换算为 dB SPL；静音按 Praat 语义记为 −300 dB
-   音强统计：按能量域平均后换算为 dB

这些实时估计优先保证响应速度和可视反馈。用于论文数据、临床或其他精密测量时，
请使用经过校准的设备，并以 Praat 等专业分析工具复核。

`npm test` 会检查 YIN 与校正自相关在 80–440 Hz、低幅度、缺失基频和高频干扰
条件下的结果，验证 Kaiser 音强、减均值与静音下限，并使用官方 Praat 6.6.30
生成的连续帧基准核对 11 kHz 和 48 kHz 输入的五条共振峰。

## 致谢与许可

Spectro Pro fork 自 Caleb Joseph 的
[Spectro](https://github.com/calebj0seph/spectro)，保留其 Git 历史与 MIT
许可证。算法和术语参考了 [Praat](https://www.fon.hum.uva.nl/praat/) 官方手册，
感谢 Praat 项目及其贡献者公开、清晰地记录语音分析方法；Spectro Pro 与 Praat 是独立
项目。项目继续以 [MIT License](LICENSE) 发布。

## 文档

-   [构建 Spectro：原作者文档中文译本](docs/making-of.zh-CN.md)
-   [Building Spectro Pro：开发历程](docs/building-spectro-pro.zh-CN.md)
-   [可视化与声学分析算法（中文）](docs/algorithm.zh-CN.md)
