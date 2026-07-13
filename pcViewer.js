// ============================================================================
// pcViewer.js —— 用 PlayCanvas 引擎加载 F-16 SOG 高斯泼溅（对比标杆）
// 依赖本地文件：public/playcanvas/playcanvas.mjs（import map 映射为 'playcanvas'）
//              public/playcanvas/camera-controls.mjs（可选，本文件用自写轨道相机）
// ============================================================================
import * as pc from 'playcanvas';

const MODEL = 'gaussian/Lockheed Martin F-16 AM/0_0/meta.json';

function log(msg, err) {
    const el = document.querySelector('#msg');
    if (el) { el.textContent = msg; el.className = err ? 'err' : ''; }
    (err ? console.error : console.log)('[pcViewer]', msg);
}

window.addEventListener('error', e => log('错误: ' + (e.message || e), true));
window.addEventListener('unhandledrejection', e =>
    log('Promise错误: ' + (e.reason && e.reason.message || e.reason), true));

async function main() {
    const canvas = document.querySelector('#app');
    log('PlayCanvas 版本: ' + pc.version + '，创建应用…');

    // 用全功能 Application 构造器（自动装配渲染器/默认渲染层/所有组件系统），
    // 而不是手拼 AppOptions —— 后者漏掉渲染层会导致相机连清屏都不执行(纯黑)。
    const app = new pc.Application(canvas, {
        graphicsDeviceOptions: { antialias: true },
    });
    app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    app.start();

    const resize = () => app.resizeCanvas();
    window.addEventListener('resize', resize);

    // 相机
    const camera = new pc.Entity('camera');
    camera.addComponent('camera', {
        clearColor: new pc.Color(0.02, 0.02, 0.03),
        fov: 50,
    });
    app.root.addChild(camera);

    log('加载 SOG 模型…');
    // 加载 gsplat（SOG 入口是 meta.json）
    const asset = new pc.Asset('f16', 'gsplat', { url: MODEL });
    asset.on('error', err => log('资源加载失败: ' + err, true));
    app.assets.add(asset);
    app.assets.load(asset);

    asset.ready(() => {
        log('模型就绪，构建实体…');
        const entity = new pc.Entity('f16');
        entity.addComponent('gsplat', { asset });
        // SOG 常见坐标系是 Y 向下，翻转 180° 使其正立
        entity.setLocalEulerAngles(0, 0, 180);
        app.root.addChild(entity);

        // 诊断：把资源/实体的关键信息打印出来
        const dbg = [];
        try {
            const res = asset.resource;
            dbg.push('resource: ' + (res ? res.constructor.name : 'null'));
            if (res && res.numSplats !== undefined) dbg.push('numSplats=' + res.numSplats);
            if (res && res.aabb) dbg.push('res.aabb center=' + res.aabb.center.toString() + ' he=' + res.aabb.halfExtents.toString());
            const gs = entity.gsplat;
            dbg.push('gsplat comp: ' + (gs ? 'ok' : 'null'));
            if (gs && gs.instance) {
                dbg.push('instance: ok');
                if (gs.instance.aabb) dbg.push('inst.aabb center=' + gs.instance.aabb.center.toString());
            } else {
                dbg.push('instance: null');
            }
        } catch (ex) { dbg.push('诊断异常: ' + ex.message); }
        console.log('[pcViewer] 诊断:', dbg.join(' | '));

        frameCameraToEntity(camera, entity);
        setupOrbit(canvas, camera, orbitTarget);
        log('渲染中 · 相机pos=' + camera.getPosition().toString(2) +
            ' target=' + orbitTarget.toString(2) + ' dist=' + orbit.dist.toFixed(1) +
            ' | ' + dbg.join(' | '));

        // instance 可能异步创建，延迟重查确认，并尝试重设 asset 触发创建
        setTimeout(() => {
            const gs = entity.gsplat;
            let s = 'instance=' + (gs && gs.instance ? 'ok' : 'null');
            if (gs && !gs.instance) {
                // 尝试重新赋值 asset 强制重建实例
                try { gs.asset = asset.id; } catch (e) {}
                s += ' -> 重设后=' + (gs.instance ? 'ok' : 'still null');
            }
            s += ' | enabled=' + entity.enabled + '/' + (gs && gs.enabled);
            s += ' | layers=' + (gs && gs.layers ? gs.layers.join(',') : '?');
            console.log('[pcViewer] 延迟诊断:', s);
            log('延迟诊断: ' + s, false);
        }, 1000);
    });

    // ---- 轨道相机 ----
    let orbitTarget = new pc.Vec3(0, 0, 0);
    let orbit = { dist: 6, yaw: 30, pitch: -15 };

    function frameCameraToEntity(cam, entity) {
        // 尝试多个可能的包围盒来源，取到就用；取不到用模型已知 bbox 兜底
        let center = new pc.Vec3(0, 0, 0);
        let radius = 0;
        const gs = entity.gsplat;
        const tryAabb = (aabb, tag) => {
            if (aabb && radius === 0) {
                center.copy(aabb.center);
                radius = aabb.halfExtents.length();
                console.log('[pcViewer] 用包围盒来源:', tag);
            }
        };
        if (gs && gs.instance) tryAabb(gs.instance.aabb, 'instance.aabb');
        if (asset.resource) tryAabb(asset.resource.aabb, 'resource.aabb');
        if (radius === 0) {
            // 兜底：F-16 的 lod-meta bbox 约 [-3.8,-3.5,-4.7]~[3.5,0.8,6.2]
            center = new pc.Vec3(0, -1.3, 0.7);
            radius = 6.5;
            console.log('[pcViewer] 包围盒取不到，用兜底值');
        }
        orbitTarget = center;
        orbit.dist = Math.max(radius * 2.2, 3);
        applyOrbit(cam);
    }

    function applyOrbit(cam) {
        const p = orbit.pitch * Math.PI / 180, y = orbit.yaw * Math.PI / 180;
        const x = orbit.dist * Math.cos(p) * Math.sin(y);
        const yy = orbit.dist * Math.sin(p);
        const z = orbit.dist * Math.cos(p) * Math.cos(y);
        cam.setPosition(orbitTarget.x + x, orbitTarget.y + yy, orbitTarget.z + z);
        cam.lookAt(orbitTarget);
    }

    function setupOrbit(cv, cam) {
        let dragging = false, lx = 0, ly = 0;
        cv.addEventListener('mousedown', e => { dragging = true; lx = e.clientX; ly = e.clientY; });
        window.addEventListener('mouseup', () => dragging = false);
        window.addEventListener('mousemove', e => {
            if (!dragging) return;
            orbit.yaw -= (e.clientX - lx) * 0.3;
            orbit.pitch += (e.clientY - ly) * 0.3;
            orbit.pitch = Math.max(-89, Math.min(89, orbit.pitch));
            lx = e.clientX; ly = e.clientY;
            applyOrbit(cam);
        });
        cv.addEventListener('wheel', e => {
            e.preventDefault();
            orbit.dist *= (1 + e.deltaY * 0.001);
            orbit.dist = Math.max(0.5, Math.min(100, orbit.dist));
            applyOrbit(cam);
        }, { passive: false });
    }
}

main().catch(e => log('启动失败: ' + (e.message || e), true));
