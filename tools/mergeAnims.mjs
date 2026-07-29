// tools/mergeAnims.mjs
// -----------------------------------------------------------------------------
// 离线构建脚本（非运行时）：把 Mixamo 的 FBX 动作合并进主角色 GLB。
//
// 背景：
//   · 主角色 GLB (alvin_rig_mixamo...) 只有蒙皮骨骼、无动画轨道；骨骼名带 Sketchfab
//     后缀，如 "mixamorig:Hips_01"。
//   · Mixamo 动作是 .fbx，PlayCanvas 运行时无法直接加载 FBX。
//   · 先用 FBX2glTF 把 .fbx 转成带动画的 .glb（骨骼名为 "mixamorig:Hips"，无后缀）。
//   · 本脚本用 @gltf-transform 把这些动画的轨道目标骨骼「重定向」到主 GLB 的真实骨骼名，
//     再把动画合并进主 GLB，产出 model/alvin_animated.glb —— PlayCanvas 一次加载即得
//     带 Walking / Jump 两个 clip 的角色，运行时无需任何重定向。
//
// 依赖（仅构建期，不进仓库运行时）：
//   npm i @gltf-transform/core fbx2gltf
//
// 用法：
//   node tools/mergeAnims.mjs
// -----------------------------------------------------------------------------

import { NodeIO } from '@gltf-transform/core';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
// 仓库根：默认取脚本上一级；跑构建时若在别处装依赖，可用 HYBRID_ROOT 覆盖。
const ROOT = process.env.HYBRID_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 主角色 GLB（含蒙皮骨骼，无动画）
const MAIN_GLB = path.join(ROOT, 'model/alvin_rig_mixamo_alvin_and_the_chipmunks.glb');
// 要合并的 Mixamo 动作 fbx：{ src: fbx 路径, clip: 合并后 clip 名 }
const ANIMS = [
    { src: path.join(ROOT, 'model/anim/Idle.fbx'),    clip: 'Idle' },
    { src: path.join(ROOT, 'model/anim/Walking.fbx'), clip: 'Walking' },
    { src: path.join(ROOT, 'model/anim/Running.fbx'), clip: 'Running' },
    { src: path.join(ROOT, 'model/anim/Jump.fbx'),    clip: 'Jump' },
];
const OUT_GLB = path.join(ROOT, 'model/alvin_animated.glb');
const TMP = path.join(ROOT, 'tools/.tmp_anim');

// 骨骼名归一化：去 "mixamorig:" 前缀、去结尾 "_数字" 后缀，转小写。
// 主 GLB "mixamorig:Hips_01" 与 fbx 转出的 "mixamorig:Hips" 归一化后都得 "hips"。
const norm = s => s.replace(/^mixamorig:?/i, '').replace(/_\d+$/, '').toLowerCase();

async function main() {
    fs.mkdirSync(TMP, { recursive: true });
    const io = new NodeIO();

    // 1) 读主 GLB，建立「归一化骨骼名 -> 主 GLB 里的真实 Node 对象」映射。
    const main = await io.read(MAIN_GLB);
    const mainNodeByNorm = {};
    main.getRoot().listNodes().forEach(n => {
        if (n.getName()) mainNodeByNorm[norm(n.getName())] = n;
    });

    // FBX2glTF 二进制路径（fbx2gltf npm 包按平台放 bin/<os>/FBX2glTF）
    const fbxPkgDir = path.dirname(require.resolve('fbx2gltf/package.json'));
    const platDir = { darwin: 'Darwin', linux: 'Linux', win32: 'Windows_NT' }[process.platform];
    const bin = path.join(fbxPkgDir, 'bin', platDir, process.platform === 'win32' ? 'FBX2glTF.exe' : 'FBX2glTF');
    fs.chmodSync(bin, 0o755);

    for (const a of ANIMS) {
        // 2) FBX -> GLB（带动画，无网格）
        const tmpGlb = path.join(TMP, a.clip + '.glb');
        execFileSync(bin, ['-i', a.src, '-o', tmpGlb, '--binary'], { stdio: 'inherit' });

        // 3) 读动作 GLB，取第一条动画，把每条通道的目标骨骼重指到主 GLB 的真实 Node，
        //    再把这条动画搬进主 Document。
        const animDoc = await io.read(tmpGlb);
        const srcAnim = animDoc.getRoot().listAnimations()[0];
        if (!srcAnim) { console.warn('无动画，跳过', a.src); continue; }

        // @gltf-transform 的 mergeDocuments/合并较繁琐；这里直接在主 Document 上重建动画：
        // 遍历源通道，读取其采样器的 input(时间) / output(值) 访问器数据，在主 Document 上
        // 新建对应的 accessor / sampler / channel，target 指向主 GLB 真实骨骼节点。
        const mainRoot = main.getRoot();
        const buffer = mainRoot.listBuffers()[0];
        const newAnim = main.createAnimation(a.clip);

        srcAnim.listChannels().forEach(ch => {
            const srcTgt = ch.getTargetNode();
            if (!srcTgt || !srcTgt.getName()) return;
            const dstNode = mainNodeByNorm[norm(srcTgt.getName())];
            if (!dstNode) return;   // 主 GLB 没有这根骨骼，丢弃

            // 只保留【旋转(rotation)】通道，丢弃 translation / scale。
            //   · Mixamo 动作里 Hips 带有根位移（root motion）——Walking/Running 会让骨架
            //     整体往前挪。但本 Demo 的角色位移是由 charEntity 坐标在代码里驱动的，
            //     若把根位移也焊进动画，播放循环回卷时角色会「突然闪回后方」。
            //   · translation/scale 套到骨长不同的主骨架上还会导致肢体错位/整体缩放。
            // 所以与 skeletalAnimation.js 的重定向一致：只用旋转 → 得到原地动画。
            if (ch.getTargetPath() !== 'rotation') return;

            const srcSampler = ch.getSampler();
            const inAcc = srcSampler.getInput();
            const outAcc = srcSampler.getOutput();

            // 复制 input / output 访问器到主 Document
            const newIn = main.createAccessor()
                .setType(inAcc.getType())
                .setArray(inAcc.getArray().slice())
                .setBuffer(buffer);
            const newOut = main.createAccessor()
                .setType(outAcc.getType())
                .setArray(outAcc.getArray().slice())
                .setBuffer(buffer);

            const newSampler = main.createAnimationSampler()
                .setInput(newIn)
                .setOutput(newOut)
                .setInterpolation(srcSampler.getInterpolation());
            newAnim.addSampler(newSampler);

            const newCh = main.createAnimationChannel()
                .setTargetNode(dstNode)
                .setTargetPath(ch.getTargetPath())
                .setSampler(newSampler);
            newAnim.addChannel(newCh);
        });

        console.log(`合并动画 ${a.clip}: ${newAnim.listChannels().length} 条通道`);
    }

    await io.write(OUT_GLB, main);
    console.log('已写出', OUT_GLB);
    fs.rmSync(TMP, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exit(1); });
