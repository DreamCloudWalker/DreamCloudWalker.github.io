## 骨骼蒙皮动画（Skeletal Animation / Skinning）

右边这个角色，是一个**带 Mixamo 骨骼、贴好纹理的 GLB 模型**。它本身**只有一副骨架和一张皮（网格），没有任何动作**；而它能走能跳，靠的是我们把 **Mixamo 下载的 `.fbx` 动作**"套"到它骨架上播放出来的。这篇教程讲清楚：骨骼动画到底是怎么让一张网格动起来的，以及不同来源的骨架怎么互相兼容。

> 主平台用的是自研的 WebGL1 框架，不做硬件蒙皮，所以这个 Demo 用 **Three.js（r97）** 单独承载，再嵌进来。

---

### 一、先分清三样东西：网格、骨骼、蒙皮权重

做角色动画，本质是三样东西的配合：

| 名称 | 是什么 | 类比 |
|---|---|---|
| **网格（Mesh）** | 角色的"皮"，一堆顶点连成的三角形，贴着纹理 | 一件套在身上的**紧身衣** |
| **骨骼（Skeleton）** | 一棵**树状的关节层级**：Hips 是根，脊柱、脖子、四肢一级级挂上去 | 衣服里面的**骨架** |
| **蒙皮权重（Skin Weights）** | 每个顶点"听哪几根骨头指挥、各听多少" | 皮肤缝在骨头上的**针脚松紧** |

关键在于：**网格顶点自己不会动**。是骨骼动，顶点跟着骨骼走。一个顶点可以同时受多根骨头影响（比如手肘处的皮肤，既受大臂也受小臂牵扯），每根骨头分配一个 0~1 的权重，加起来等于 1。

> 🧤 **比喻**：把手伸进一只软手套。你的手指骨（骨骼）一弯，手套表面（网格顶点）就跟着弯——但指缝之间的手套布料，是被**两根手指同时**拉扯的，各占一半。这个"各占一半"就是蒙皮权重。

---

### 二、线性混合蒙皮（LBS）：顶点到底怎么被算出来

这是骨骼动画的数学核心，其实只有一个公式。

每根骨头都有一个**当前变换矩阵** `M_j`（它现在相对初始姿态转了多少、移了多少）。对于一个顶点 `v`，它受 `n` 根骨头影响、权重为 `w_j`，那么它的最终位置就是：

```
v' = Σ  w_j · (M_j · B_j⁻¹) · v
     j
```

- `B_j⁻¹` 叫**逆绑定矩阵（inverse bind matrix）**：先把顶点从模型空间"拉回"到骨头 j 的初始局部空间；
- `M_j`：再按骨头现在的姿态把它变换回世界；
- `w_j`：按权重把各骨头给出的结果**加权平均**。

一句话：**每根影响它的骨头，都把这个顶点"带"到一个新位置，最后按权重取平均。** 这就是 **LBS（Linear Blend Skinning，线性混合蒙皮）**，绝大多数实时角色都用它，而且这一步在 **GPU 顶点着色器里**完成，非常快。

> Three.js 的 `SkinnedMesh` 已经把这套 GPU 蒙皮封装好了——我们只要把骨骼的当前姿态喂给它，顶点变形它自动算。

---

### 三、动画从哪来：关键帧 + AnimationMixer

有了会变形的骨架，还需要"让骨头动起来的剧本"，这就是 **AnimationClip（动画片段）**。

一个 clip 里存的是每根骨头的**关键帧轨道（KeyframeTrack）**：在第 0.0 秒，Hips 的旋转是这个四元数；第 0.3 秒变成那个……中间的时刻由引擎**插值**补出来。走路、跑步、跳舞，各是一个 clip。

播放时，`AnimationMixer` 每帧做三件事：

1. 按当前时间在每条轨道上**插值**出骨头的局部变换（位置/旋转/缩放）；
2. 把这些变换写进骨骼层级，逐级累乘算出每根骨头的世界矩阵 `M_j`；
3. `SkinnedMesh` 拿着 `M_j` 跑上一节的 LBS 公式，顶点变形。

切换动作时用 `crossFadeTo` 做一个 0.3 秒的**交叉淡入淡出**，两个 clip 的权重此消彼长，动作之间就不会硬切。

```javascript
mixer = new THREE.AnimationMixer(skinnedRoot);
var action = mixer.clipAction(clip);
action.play();
// 每帧：
mixer.update(deltaTime);   // 插值 + 更新骨骼 → SkinnedMesh 自动蒙皮
```

---

### 四、关键难点：Mixamo 的 .fbx 动作，怎么套到这个 GLB 上？

这是本 Demo 最容易踩坑、也最实用的一环。

**问题**：这个 GLB 是经 [Sketchfab](https://sketchfab.com/) 转换过的，它的骨骼被重命名成了带后缀的形式：

```
mixamorig:Hips_01   mixamorig:Spine_02   mixamorig:LeftForeArm_010 ...
```

而你直接从 Mixamo 下载的 `.fbx` 动作里，动画轨道绑定的骨骼名却是：

```
mixamorigHips       mixamorigSpine       mixamorigLeftForeArm ...
```

**名字对不上**，`AnimationMixer` 就找不到该驱动哪根骨头，动作套上去毫无反应。解决办法叫**骨骼重定向（retargeting）**——本质是"改名对齐"。

**做法**：写一个归一化函数，把两边的名字都削成同一个"语义名"（去前缀、去数字后缀、转小写），再建一张映射表：

```javascript
function normalizeBoneName(name) {
    return name
        .replace(/^mixamorig[:_]?/i, '')  // 去 "mixamorig:" / "mixamorig" 前缀
        .replace(/_\d+$/, '')             // 去 Sketchfab 数字后缀，如 _010
        .toLowerCase();
}
// "mixamorig:LeftForeArm_010" → "leftforearm"
// "mixamorigLeftForeArm"      → "leftforearm"   ✅ 对上了
```

然后遍历 fbx clip 的每条轨道，把轨道名改写成 GLB 里**真实存在**的骨骼名：

```javascript
srcClip.tracks.forEach(function (track) {
    var [boneName, prop] = splitTrackName(track.name);       // "mixamorigHips", "quaternion"
    var realName = boneByKey[normalizeBoneName(boneName)];    // → "mixamorig:Hips_01"
    if (!realName) return;                                    // GLB 没这根骨头，丢弃
    var t = track.clone();
    t.name = realName + '.' + prop;                           // 改名对齐
    newTracks.push(t);
});
```

**还有一个坑**：位置轨道（position）只保留 **Hips（根骨）** 的，其余骨头的平移一律丢弃、沿用绑定姿态。因为两副骨架的**骨长可能不同**，如果连每根骨头的平移都照搬，四肢会错位、拉伸变形。这是标准的 Mixamo 重定向做法——**只旋转、根节点才平移**。

---

### 五、动作文件怎么准备（给想动手的你）

1. 打开 [mixamo.com](https://www.mixamo.com/)，随便选一个动作（Idle / Walking / Running / Dancing…）；
2. 下载时选 **FBX Binary**，`Skin` 选 **Without Skin** 即可（我们只要动作数据，不要它自带的网格）；
3. 把下载的 `.fbx` 改名放进本项目的 `model/anim/` 目录，文件名对上 `skeletalAnimation.js` 里 `FBX_CLIPS` 的登记（如 `Idle.fbx`、`Walking.fbx`）；
4. 刷新页面，控件面板就会多出对应的动作按钮。

> FBXLoader 依赖 `inflate.min.js` 解压二进制 FBX（Mixamo 的 fbx 是 deflate 压缩的），本项目已经引入。找不到的动作文件会被静默跳过，不影响模型显示。

---

### 小结

- 角色动画 = **网格（皮） + 骨骼（架子） + 蒙皮权重（针脚）** 三者配合；
- 顶点变形用 **LBS**：每根影响它的骨头把顶点带到新位置，按权重平均，跑在 GPU 上；
- **AnimationMixer** 逐帧插值关键帧、更新骨骼姿态，`SkinnedMesh` 自动蒙皮；切换动作用交叉淡入；
- 不同来源的骨架靠**骨骼重定向**兼容：归一化骨骼名 → 改写轨道名对齐；位置轨道只留根节点；
- 勾选"显示骨架"可以看到红色的骨骼层级，直观感受"骨头带动顶点"。

