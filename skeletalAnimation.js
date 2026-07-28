// 骨骼蒙皮动画 Demo（Three.js r97）
// -----------------------------------------------------------------------------
// 1) 用 GLTFLoader 载入带 mixamo 骨骼 + 贴图的 GLB（本身无动画，只有蒙皮网格 + 骨架）；
// 2) 用 FBXLoader 载入 Mixamo 下载的 .fbx 动作，提取其中的 AnimationClip；
// 3) 因为 Sketchfab 转换后 GLB 骨骼名带了后缀（mixamorig:Hips_01），而 FBX 轨道名是
//    mixamorigHips，二者对不上，需要做一次"骨骼名重定向"：把 FBX 轨道名改写成 GLB 里
//    真实存在的骨骼名，再交给 AnimationMixer 播放；
// 4) AnimationMixer 在每帧根据 clip 更新每根骨骼的局部变换，Three.js 的 SkinnedMesh
//    在 GPU 上做线性混合蒙皮（LBS），驱动网格顶点跟着骨骼动。
// -----------------------------------------------------------------------------

var GLB_URL = './model/alvin_rig_mixamo_alvin_and_the_chipmunks.glb';

// Mixamo 动作文件清单：把从 mixamo 下载的 .fbx 放进 model/anim/ 并在这里登记即可。
// url 是文件路径，name 是按钮显示名（留空则自动用文件名）。静态站点无法列目录，
// 所以这里预登记一批常见 Mixamo 动作名，找不到的文件会被静默跳过（按钮不出现）。
var FBX_CLIPS = [
    { url: './model/anim/Idle.fbx' },
    { url: './model/anim/Walking.fbx' },
    { url: './model/anim/Running.fbx' },
    { url: './model/anim/Jump.fbx' },
    { url: './model/anim/Dance.fbx' },
    { url: './model/anim/Dancing.fbx' },
    { url: './model/anim/Wave.fbx' }
];

// 从 url 取文件名（去扩展名）作为默认按钮名，如 ".../Walking.fbx" -> "Walking"。
function clipLabelFromUrl(url) {
    var base = url.split('/').pop();
    return base.replace(/\.fbx$/i, '');
}

var scene, camera, renderer, controls, clock;
var mixer = null;                 // 当前 GLB 模型的动画混合器
var skinnedRoot = null;           // GLB 载入后的根对象（含 SkinnedMesh + 骨架）
var skeletonHelper = null;        // 骨架可视化
var boneByKey = {};               // 归一化骨骼名 -> 真实骨骼名，供重定向使用
var bindPose = [];                // 绑定姿态快照：[{bone, pos, quat, scale}]，切回 T-Pose 用
var actions = {};                 // clipKey -> AnimationAction
var currentAction = null;
var playSpeed = 1.0;
var statusEl, clipButtonsEl;

// embed 模式：被 index.html 以 iframe(?embed=1) 嵌入时隐藏本页 UI，控件走 postMessage。
var isEmbed = new URLSearchParams(location.search).get('embed') === '1';

function setStatus(s) { if (statusEl) statusEl.textContent = s; }

// -----------------------------------------------------------------------------
// 骨骼名归一化：去掉 "mixamorig:" / "mixamorig" 前缀和结尾的 "_数字" 后缀，统一小写。
// GLB:  "mixamorig:LeftForeArm_010"  -> "leftforearm"
// FBX:  "mixamorigLeftForeArm"       -> "leftforearm"
// 这样两边就能按语义骨骼名对齐，完成重定向。
// -----------------------------------------------------------------------------
function normalizeBoneName(name) {
    var n = name;
    n = n.replace(/^mixamorig[:_]?/i, '');   // 去前缀
    n = n.replace(/_\d+$/, '');              // 去 Sketchfab 数字后缀，如 _010
    n = n.replace(/_end$/i, 'end');          // 处理 *_end 结尾骨骼
    return n.toLowerCase();
}

// -----------------------------------------------------------------------------
// 场景初始化
// -----------------------------------------------------------------------------
function initScene() {
    var canvas = document.getElementById('glcanvas');
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x1b2330);

    camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    camera.position.set(0, 120, 320);

    renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    renderer.gammaOutput = true;
    renderer.gammaFactor = 2.2;

    // 光照：一盏方向光 + 半球环境光，让 PBR/标准材质的贴图正常显示。
    var hemi = new THREE.HemisphereLight(0xffffff, 0x444455, 0.9);
    hemi.position.set(0, 200, 0);
    scene.add(hemi);
    var dir = new THREE.DirectionalLight(0xffffff, 0.9);
    dir.position.set(120, 200, 160);
    scene.add(dir);

    // 地面网格，给一个空间参照。
    var grid = new THREE.GridHelper(400, 20, 0x335577, 0x223344);
    scene.add(grid);

    controls = new THREE.TrackballControls(camera, canvas);
    controls.rotateSpeed = 3.0;
    controls.zoomSpeed = 1.5;
    controls.noPan = false;
    controls.staticMoving = true;
    controls.target.set(0, 90, 0);   // 大致对准角色胸口

    clock = new THREE.Clock();
}

// -----------------------------------------------------------------------------
// 载入 GLB 蒙皮模型
// -----------------------------------------------------------------------------
function loadModel() {
    var loader = new THREE.GLTFLoader();
    loader.load(GLB_URL, function (gltf) {
        skinnedRoot = gltf.scene;
        scene.add(skinnedRoot);

        // 收集所有骨骼，建立"归一化名 -> 真实名"映射，供 FBX 重定向使用。
        // 同时快照绑定姿态（每根骨骼的初始 局部 变换），切回 T-Pose 时逐骨复位。
        skinnedRoot.traverse(function (obj) {
            if (obj.isBone) {
                boneByKey[normalizeBoneName(obj.name)] = obj.name;
                bindPose.push({
                    bone: obj,
                    pos: obj.position.clone(),
                    quat: obj.quaternion.clone(),
                    scale: obj.scale.clone()
                });
            }
        });

        // 为 SkinnedMesh 建立 AnimationMixer。
        mixer = new THREE.AnimationMixer(skinnedRoot);

        // 骨架可视化（默认隐藏）。
        skeletonHelper = new THREE.SkeletonHelper(skinnedRoot);
        skeletonHelper.material.linewidth = 2;
        skeletonHelper.visible = false;
        scene.add(skeletonHelper);

        frameModel();

        // 若 GLB 自带动画则直接登记（本模型没有，但保留通用性）。
        if (gltf.animations && gltf.animations.length) {
            gltf.animations.forEach(function (clip, i) {
                registerClip('glb_' + i, clip.name || ('内置动画' + i), clip);
            });
        }

        setStatus('模型已加载：' + Object.keys(boneByKey).length + ' 根骨骼。正在加载动作…');
        loadFbxClips();
    }, undefined, function (err) {
        console.error(err);
        setStatus('模型加载失败：' + GLB_URL);
    });
}

// 自动把相机框住模型：根据包围盒设定 target 和距离。
function frameModel() {
    var box = new THREE.Box3().setFromObject(skinnedRoot);
    var size = box.getSize(new THREE.Vector3());
    var center = box.getCenter(new THREE.Vector3());
    var maxDim = Math.max(size.x, size.y, size.z);
    controls.target.copy(center);
    camera.position.set(center.x, center.y + size.y * 0.15, center.z + maxDim * 1.8);
    camera.near = maxDim / 100;
    camera.far = maxDim * 100;
    camera.updateProjectionMatrix();
}

// -----------------------------------------------------------------------------
// 载入 Mixamo FBX 动作并重定向到 GLB 骨骼
// -----------------------------------------------------------------------------
function loadFbxClips() {
    var fbxLoader = new THREE.FBXLoader();
    var pending = FBX_CLIPS.length;
    if (pending === 0) { finishLoading(); return; }

    FBX_CLIPS.forEach(function (item, idx) {
        fbxLoader.load(item.url, function (fbxObject) {
            // Mixamo 的 fbx 里动作在 animations[0]。
            if (fbxObject.animations && fbxObject.animations.length) {
                var clip = retargetClip(fbxObject.animations[0]);
                if (clip) registerClip('fbx_' + idx, item.name || clipLabelFromUrl(item.url), clip);
            }
            if (--pending === 0) finishLoading();
        }, undefined, function () {
            // 文件不存在就跳过（用户可能还没放 fbx），不报错阻塞。
            console.warn('跳过未找到的动作文件: ' + item.url);
            if (--pending === 0) finishLoading();
        });
    });
}

// 重定向：把一个 Mixamo AnimationClip 的轨道名从 "mixamorigHips.quaternion"
// 改写成 GLB 里真实存在的骨骼名 "mixamorig:Hips_01.quaternion"。
// 找不到对应骨骼的轨道会被丢弃（例如 fbx 带的多余节点）。
//
// 关键：跨骨架重定向时，只保留【旋转(quaternion)】轨道！
//   - scale 轨道：Mixamo fbx 骨骼常带缩放关键帧，套到 GLB 上会把模型整体缩小/变形；
//   - position 轨道：两副骨架骨长不同，照搬平移会导致肢体错位、模型被拽走；
//     Mixamo 的位移量还是【厘米级】(约 100 倍)，会让模型缩成一个点。
// 所以标准做法是【只用旋转】，得到原地动画，模型比例/位置完全正确。
function retargetClip(srcClip) {
    var newTracks = [];
    srcClip.tracks.forEach(function (track) {
        // 轨道名形如 "mixamorigHips.quaternion" 或 "mixamorig:Hips.position"
        var dot = track.name.lastIndexOf('.');
        if (dot < 0) return;
        var boneName = track.name.substring(0, dot);
        var prop = track.name.substring(dot + 1);           // position / quaternion / scale
        var realName = boneByKey[normalizeBoneName(boneName)];
        if (!realName) return;                              // GLB 里没有这根骨骼，丢弃

        // 只保留旋转轨道，丢弃 position / scale（原地动画，避免缩放/位移错乱）。
        if (prop !== 'quaternion') return;

        // 直接改写轨道名对齐到 GLB 真实骨骼名（源 clip 来自随后丢弃的 fbx 对象，
        // 原地修改安全；r97 的 KeyframeTrack 没有 clone()）。
        track.name = realName + '.' + prop;
        newTracks.push(track);
    });
    if (newTracks.length === 0) return null;
    return new THREE.AnimationClip(srcClip.name || 'clip', srcClip.duration, newTracks);
}

function registerClip(key, label, clip) {
    var action = mixer.clipAction(clip);
    actions[key] = action;
    // 建按钮
    var btn = document.createElement('button');
    btn.className = 'act';
    btn.textContent = label;
    btn.setAttribute('data-clip', key);
    btn.addEventListener('click', function () { playClip(key); });
    clipButtonsEl.appendChild(btn);
}

function finishLoading() {
    var n = Object.keys(actions).length;
    if (n > 0) {
        setStatus('就绪：' + n + ' 个动作。点击按钮切换，或拖动旋转视角。');
        // 默认播放第一个动作。
        playClip(Object.keys(actions)[0]);
    } else {
        setStatus('模型已加载（' + Object.keys(boneByKey).length +
                  ' 根骨骼），但没有找到动作文件。把 Mixamo .fbx 放进 model/anim/ 即可播放。');
    }
    // embed 模式：把动作列表回传给主页面，让它补齐控件面板按钮。
    if (isEmbed && window.__reportClips) window.__reportClips();
}

// 切换动作，带 0.3s 交叉淡入淡出。
function playClip(key) {
    if (key === '__bind') {
        // 停止所有动作并把每根骨骼复位到绑定姿态（否则会残留动画最后一帧的变换）。
        if (mixer) mixer.stopAllAction();
        currentAction = null;
        restoreBindPose();
    } else {
        var next = actions[key];
        if (!next) return;
        next.reset();
        next.setEffectiveTimeScale(playSpeed);
        next.setEffectiveWeight(1.0);
        next.fadeIn(0.3);
        next.play();
        if (currentAction && currentAction !== next) currentAction.crossFadeTo(next, 0.3, false);
        currentAction = next;
    }
    // 更新按钮高亮
    var btns = clipButtonsEl.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle('on', btns[i].getAttribute('data-clip') === key);
    }
}

// 把所有骨骼恢复到载入时快照的绑定姿态（T-Pose）。
function restoreBindPose() {
    bindPose.forEach(function (b) {
        b.bone.position.copy(b.pos);
        b.bone.quaternion.copy(b.quat);
        b.bone.scale.copy(b.scale);
    });
}

// -----------------------------------------------------------------------------
// 渲染循环
// -----------------------------------------------------------------------------
function animate() {
    requestAnimationFrame(animate);
    var dt = clock.getDelta();
    if (mixer) mixer.update(dt);
    controls.update();
    renderer.render(scene, camera);
}

// -----------------------------------------------------------------------------
// 本页 UI 控件（embed 模式下这些控件被隐藏，改由主页面经 postMessage 驱动）
// -----------------------------------------------------------------------------
function bindLocalUI() {
    var sp = document.getElementById('s-speed');
    var spv = document.getElementById('v-speed');
    sp.addEventListener('input', function () {
        setSpeed(this.value / 100);
        spv.textContent = playSpeed.toFixed(2);
    });
    document.getElementById('c-skel').addEventListener('change', function () {
        setSkeleton(this.checked);
    });
    document.getElementById('c-mesh').addEventListener('change', function () {
        setMesh(this.checked);
    });
    // 绑定姿态按钮
    var bindBtn = clipButtonsEl.querySelector('[data-clip="__bind"]');
    if (bindBtn) bindBtn.addEventListener('click', function () { playClip('__bind'); });
}

// 供本页 UI 和 embed postMessage 共用的状态设置函数。
function setSpeed(v) {
    playSpeed = v;
    if (currentAction) currentAction.setEffectiveTimeScale(playSpeed);
}
function setSkeleton(on) { if (skeletonHelper) skeletonHelper.visible = !!on; }
function setMesh(on) {
    if (!skinnedRoot) return;
    skinnedRoot.traverse(function (o) { if (o.isMesh) o.visible = !!on; });
}

// -----------------------------------------------------------------------------
// embed 模式：接收主页面（index.html）经 postMessage 发来的控件事件。
// 约定与 neuralRender 一致：{ __embedCtrl:true, target:'skel', key, value }
// -----------------------------------------------------------------------------
function setupEmbed() {
    if (!isEmbed) return;
    document.body.classList.add('embed');
    window.addEventListener('message', function (e) {
        var d = e.data;
        if (!d || !d.__embedCtrl || d.target !== 'skel') return;
        if (d.key === 'clip')      playClip(d.value);
        else if (d.key === 'speed') setSpeed(+d.value);
        else if (d.key === 'skeleton') setSkeleton(!!d.value);
        else if (d.key === 'mesh') setMesh(!!d.value);
    });
    // 主页面可能想知道有哪些动作可选：加载完成后回传 clip 列表。
    window.__reportClips = function () {
        var list = Object.keys(actions).map(function (k) {
            return { key: k, label: clipButtonsEl.querySelector('[data-clip="' + k + '"]').textContent };
        });
        var activeKey = '__bind';
        if (currentAction) {
            for (var k in actions) { if (actions[k] === currentAction) { activeKey = k; break; } }
        }
        parent.postMessage({ __embedReport: true, target: 'skel', clips: list, active: activeKey }, '*');
    };
}

function resize() {
    var canvas = renderer.domElement;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== w || canvas.height !== h) {
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
    }
}
window.addEventListener('resize', resize);

// -----------------------------------------------------------------------------
// 启动
// -----------------------------------------------------------------------------
(function main() {
    statusEl = document.getElementById('status');
    clipButtonsEl = document.getElementById('clip-buttons');
    setupEmbed();
    initScene();
    bindLocalUI();
    resize();
    loadModel();
    animate();
})();



