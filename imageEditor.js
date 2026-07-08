const DEGREE_TO_RADIUS = Math.PI / 180;
const CAMERA_POSITION = vec3.fromValues(0.0, 0.0, 10.0);
// 定义渲染模式常量
const RenderMode = {
    FULL:        1 << 0,  // 二进制: 00000001 (默认全屏模式)
    FIT:         1 << 1,  // 二进制: 00000010 (填充模式)
    FILL:        1 << 2,  // 二进制: 00000100 (适应模式)
    KEEP_SCALE:  1 << 3,  // 二进制: 00001000 (保持原始比例)
    WIDTH_FILL:  1 << 4,  // 二进制: 00010000 (宽度填充)
    HEIGHT_FILL: 1 << 5   // 二进制: 00100000 (高度填充)
  };

var mPlaneTextureInfo = null;
var mLutTextureInfo = null;
var mVertices = [];
var mTexCoods = [];
var mViewportWidth = 0;
var mViewportHeight = 0;
var mPitching = 0.0;
var mYawing = 0.0;
var mRolling = 0.0;
var mScale = 1.0;
var mMirrorX = 1.0; // X镜像翻转(scaleX)
var mMirrorY = 1.0; // Y镜像翻转(scaleY)
var mTransX = 0.0;
var mTransY = 0.0;
var mProjectionMatrix = mat4.create();
var mModelMatrix = mat4.create();
var mViewMatrix = mat4.create();
var mMvpMatrix = mat4.create();
var mProgram = null;
var mContinuous = true;
var mThen = 0;
var mBuffers = null;
var mGl = null;

var mDumpFBO = null;
var mDumpOneFrame = false;

var mIsDragging = false; // 是否正在拖动
var mLastMouseX = 0; // 上一次鼠标的 X 坐标
var mLastMouseY = 0; // 上一次鼠标的 Y 坐标

var mUIImageEdit = null;

var mLineProgram = null;
let isCropping = false; // 是否处于裁剪模式
let cropBox = { x: 0, y: 0, width: 0, height: 0 }; // 裁剪框的初始位置和大小
let initCropBox = { x: 0, y: 0, width: 0, height: 0 }; // 裁剪框的初始位置和大小
let isDraggingCropBox = false; // 是否正在拖动裁剪框
let cropDragMode = null; // 当前裁剪框拖动模式（'move', 'resize-top', 'resize-bottom', etc.）

// 被裁剪框框选区域在原始纹理 UV 上的范围（v 向上，与顶点 texcoord 一致）。
// 默认 (0,0,1,1) 表示显示整张图片；裁剪后收缩为子区域，随后子区域会被 fitCenter 到整个 Canvas。
// 参考 EditCropRotateState.kt 的 textureCropRect —— 这里所有旋转/镜像/缩放/平移都通过 MVP 逆变换自动折算，
// 因此裁剪与旋转、镜像操作天然关联。
let mCropUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };
let mCropped = false; // 是否已经执行过裁剪（用于把裁剪按钮切换成“还原”）
// applyCrop 提交时的基准采样窗口。窗口平移/缩放（露出被裁内容）以它为上限，
// 避免缩小画面时把采样窗口无限放大到整幅纹理、把裁剪结果“还原”掉。
let mCropBaseUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };

function main() {
    const canvas = document.querySelector("#glcanvas");
    // Initialize the GL context
    mGl = canvas.getContext("webgl") || canvas.getContext('experimental-webgl');

    // Only continue if WebGL is available and working
    if (!mGl) {
        alert("Unable to initialize WebGL. Your browser or machine may not support it.");
        return;
    }

    mViewportWidth = canvas.clientWidth;
    mViewportHeight = canvas.clientHeight;
    mGl.viewport(0, 0, mViewportWidth, mViewportHeight);

    // Add mouse wheel event listener
    canvas.addEventListener('wheel', onMouseWheel);
    // Add double-click event listener
    canvas.addEventListener('dblclick', onMouseDoubleClick);

    // 添加鼠标事件监听
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('mousemove', onMouseMove);
    canvas.addEventListener('mouseup', onMouseUp);
    canvas.addEventListener('mouseleave', onMouseUp); // 鼠标离开时也停止拖动

    // create view matrix
    mViewMatrix = mat4.create();
    // mat4.lookAt(mViewMatrix, CAMERA_POSITION, vec3.fromValues(0.0, 0.0, 0.0), vec3.fromValues(0.0, 1.0, 0.0));

    // Create a perspective matrix
    // const fov = 45 * DEGREE_TO_RADIUS;   // in radians
    // const aspect = mGl.canvas.clientWidth / mGl.canvas.clientHeight;
    // const zNear = 0.1;
    // const zFar = 1000.0;

    // note: glmatrix.js always has the first argument
    // as the destination to receive the result.
    mProjectionMatrix = mat4.create();
    // mat4.perspective(mProjectionMatrix, fov, aspect, zNear, zFar);

    mPlaneTextureInfo = loadTextureByUrl(mGl, './texture/image_edit.jpg');

    // init shader
    updateShader();
    loadLineShadersByPath('./shader/line.vs', './shader/line.fs');

    mBuffers = initBuffers(mGl);
    
    requestAnimationFrame(render);

    initImageEditBlog();
    onVideoModeChange(); // 初始化视频模式 UI 状态
}

// Draw the scene repeatedly
function render(now) {
    now *= 0.001;  // convert to seconds
    const deltaTime = now - mThen;
    mThen = now;
    // draw scene
    drawScene(mGl, mProgram, mBuffers, deltaTime);

    if (mContinuous)
        requestAnimationFrame(render);
}

function updateShader() {
    // Vertex shader program
    const vsSource = document.getElementById('id_vertex_shader').value;
    // Fragment shader program
    const fsSource = document.getElementById('id_fragment_shader').value;

    // Initialize a shader program
    const vertexShader = loadShader(mGl, mGl.VERTEX_SHADER, vsSource);
    const fragmentShader = loadShader(mGl, mGl.FRAGMENT_SHADER, fsSource);
  
    // Create the shader program
    const shaderProgram = mGl.createProgram();
    mGl.attachShader(shaderProgram, vertexShader);
    mGl.attachShader(shaderProgram, fragmentShader);
    mGl.linkProgram(shaderProgram);
  
    // If creating the shader program failed, alert
    if (!mGl.getProgramParameter(shaderProgram, mGl.LINK_STATUS)) {
        alert('Unable to initialize the shader program: ' + mGl.getProgramInfoLog(shaderProgram));
        return null;
    }

    // Collect all the info needed to use the shader program
    mProgram = {
        program: shaderProgram,
        attribLocations: {
            vertexPosition: mGl.getAttribLocation(shaderProgram, 'aPosition'),
            textureCoord: mGl.getAttribLocation(shaderProgram, 'aTexCoord')
        },
        uniformLocations: {
            uProjectionMatrixHandle: mGl.getUniformLocation(shaderProgram, 'uProjectionMatrix'),
            uModelMatrixHandle: mGl.getUniformLocation(shaderProgram, 'uModelMatrix'),
            uViewMatrixHandle: mGl.getUniformLocation(shaderProgram, 'uViewMatrix'),
            uTextureHandle: mGl.getUniformLocation(shaderProgram, 'uTexture'),
            uLutTextureHandle: mGl.getUniformLocation(shaderProgram, 'uLutTexture'),
            uTileSizeHandle: mGl.getUniformLocation(shaderProgram, 'uTileSize'),
            uLutSizeHandle: mGl.getUniformLocation(shaderProgram, 'uLutSize')
        },
    };
}

// creates a shader of the given type, uploads the source and compiles it.
function loadShader(mGl, type, source) {
    const shader = mGl.createShader(type);
  
    // Send the source to the shader object
    mGl.shaderSource(shader, source);
  
    // Compile the shader program
    mGl.compileShader(shader);
  
    // See if it compiled successfully
    if (!mGl.getShaderParameter(shader, mGl.COMPILE_STATUS)) {
        alert('An error occurred compiling the shaders: ' + mGl.getShaderInfoLog(shader));
        mGl.deleteShader(shader);
        return null;
    }
  
    return shader;
}

function initBuffers(gl) {
    mVertices = createPlaneVertices();
    mTexCoods = generateTexCoord();

    // Create a buffer for the sphere's positions.
    const positionBuffer = gl.createBuffer();
    // Select the positionBuffer as the one to apply buffer operations to from here out.
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mVertices), gl.STATIC_DRAW);

    // Create a buffer for the viewFrustum's color.
    const uvBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mTexCoods), gl.STATIC_DRAW);

    // 创建裁剪框顶点缓冲区
    const cropBoxBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, cropBoxBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([]), gl.DYNAMIC_DRAW); // 初始为空

    return {
        position: positionBuffer,
        uv: uvBuffer,
        cropBox: cropBoxBuffer
    };
}

function updateCropBoxBuffer(gl, cropBox) {
    const cropBoxVertices = [
        cropBox.x, cropBox.y, 0.0, // 左下角
        cropBox.x + cropBox.width, cropBox.y, 0.0, // 右下角
        cropBox.x + cropBox.width, cropBox.y + cropBox.height, 0.0, // 右上角
        cropBox.x, cropBox.y + cropBox.height, 0.0 // 左上角
    ];

    gl.bindBuffer(gl.ARRAY_BUFFER, mBuffers.cropBox);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cropBoxVertices), gl.DYNAMIC_DRAW);
}

function loadTextureByImage(gl, image) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // 加载图片到纹理
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);

    // 设置纹理参数
    // if (isPowerOf2(image.width) && isPowerOf2(image.height)) {
    //     gl.generateMipmap(gl.TEXTURE_2D);
    //     gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    // } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // }

    gl.bindTexture(gl.TEXTURE_2D, null);

    return {
        texture: texture,
        width: image.width,
        height: image.height,
        aspectRatio: image.width / image.height
    };
}

// Initialize a texture and load an image.
// When the image finished loading copy it into the texture.
function loadTextureByUrl(gl, url) {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
  
    // Because images have to be download over the internet
    // they might take a moment until they are ready.
    // Until then put a single pixel in the texture so we can
    // use it immediately. When the image has finished downloading
    // we'll update the texture with the contents of the image.
    const level = 0;
    const internalFormat = gl.RGBA;
    const width = 1;
    const height = 1;
    const border = 0;
    const srcFormat = gl.RGBA;
    const srcType = gl.UNSIGNED_BYTE;
    const pixel = new Uint8Array([255, 255, 255, 255]);
    // 1表示翻转，0表示不翻转，参考 https://juejin.im/post/5d4423c4f265da038f47ef87
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1); 
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, level, internalFormat,
                  width, height, border, srcFormat, srcType,
                  pixel);
  
    const image = new Image();
    // 存储宽高的对象
    const textureInfo = {
        texture: texture,
        width: 0,  // 将在onload中更新
        height: 0,
        aspectRatio: 0
    };
    image.onload = function() {
      // 记录原始宽高
      textureInfo.width = image.width;
      textureInfo.height = image.height;
      textureInfo.aspectRatio = image.width / image.height;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, level, internalFormat,
                    srcFormat, srcType, image);
  
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      // WebGL1 has different requirements for power of 2 images
      // vs non power of 2 images so check if the image is a
      // power of 2 in both dimensions.
    //   if (isPowerOf2(image.width) && isPowerOf2(image.height)) {
    //      // Yes, it's a power of 2. Generate mips.
    //      gl.generateMipmap(gl.TEXTURE_2D);
    //      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    //   }

        gl.bindTexture(gl.TEXTURE_2D, null);
    };

    // 错误处理
    image.onerror = function() {
        console.error(`Failed to load texture: ${url}`);
    };

    image.src = url;
  
    return textureInfo;
}

function isPowerOf2(value) {
    return (value & (value - 1)) == 0;
}

function createPlaneVertices() {
    var vertices = [-1.0, -1.0, 0.0, 1.0, -1.0, 0.0, -1.0,  1.0, 0.0, 1.0,  1.0, 0.0];
    
    return vertices;
}

function generateTexCoord() {
    // 顶点顺序: (-1,-1),(1,-1),(-1,1),(1,1) —— 对应纹理 UV 的四角。
    // 使用 mCropUV 作为当前显示的子区域（默认整张图 0..1）。
    const u0 = mCropUV.u0, v0 = mCropUV.v0, u1 = mCropUV.u1, v1 = mCropUV.v1;
    return [u0, v0, u1, v0, u0, v1, u1, v1];
}

// 根据当前 mCropUV 重新上传纹理坐标缓冲区
function updateTexCoordBuffer(gl) {
    mTexCoods = generateTexCoord();
    gl.bindBuffer(gl.ARRAY_BUFFER, mBuffers.uv);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mTexCoods), gl.STATIC_DRAW);
}

// 当前裁剪后的图片像素尺寸（未考虑旋转 90/270 的宽高交换）
function getCroppedTexSize() {
    const fullW = mPlaneTextureInfo ? mPlaneTextureInfo.width : 0;
    const fullH = mPlaneTextureInfo ? mPlaneTextureInfo.height : 0;
    return {
        width: (mCropUV.u1 - mCropUV.u0) * fullW,
        height: (mCropUV.v1 - mCropUV.v0) * fullH
    };
}

function onKeyPress(event) {
    switch (String.fromCharCode(event.keyCode)) {
        case 'P':
        case 'p':
            pause();
            break;
        case 'R':
        case 'r':
            resume();
            break;
        default:
            break;
    }
}

function pause() {
    mContinuous = false;
}

function resume() {
    mContinuous = true;
    requestAnimationFrame(render);
}

function rotate() {
    mRolling = (mRolling + 90.0) % 360.0;
    refreshCropBoxIfCropping();
}

function mirrorX() {
    mMirrorX = -1.0 * mMirrorX; // 切换镜像状态
    refreshCropBoxIfCropping();
}

function mirrorY() {
    mMirrorY = -1.0 * mMirrorY; // 切换镜像状态
    refreshCropBoxIfCropping();
}

// 旋转/镜像后，若处于裁剪模式则把裁剪框重新贴合到 fitCenter 后的显示矩形
function refreshCropBoxIfCropping() {
    if (!isCropping) return;
    mScale = 1.0;
    mTransX = 0.0;
    mTransY = 0.0;
    cropBox = computeFullDisplayCropBox();
    initCropBox = { ...cropBox };
    updateCropBoxBuffer(mGl, cropBox);
}

function save() {
    mDumpOneFrame = true;
}

function loadImage(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function(e) {
        const img = new Image();
        img.onload = function() {
            // 停止视频播放（如果有）
            stopVideoPlayback();
            // 创建纹理并加载图片
            const textureInfo = loadTextureByImage(mGl, img);
            mPlaneTextureInfo = textureInfo; // 更新全局纹理信息
            resetCropStateForNewTexture();
            console.log("Image loaded successfully");
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function calcScaleWithRenderMode(srcWidth, srcHeight, dstWidth, dstHeight, renderMode) {
    if (srcWidth == 0 || srcHeight == 0 || dstWidth == 0 || dstHeight == 0) {
        console.error("calcScaleWithRenderMode: invalid size");
        return { width: 0, height: 0 };
    }

    const srcRatio = srcWidth / srcHeight;
    const dstRatio = dstWidth / dstHeight;
    const sdwRatio = srcWidth / dstWidth;
    const sdhRatio = srcHeight / dstHeight;
    const srcHwRatio = srcHeight / srcWidth;
    const dstHwRatio = dstHeight / dstWidth;

    if ((renderMode & RenderMode.FULL) == RenderMode.FULL) {
        if ((renderMode & RenderMode.FILL) == RenderMode.FILL) {
            if (sdwRatio < sdhRatio) {
                return { width: 1, height: dstRatio / srcRatio };
            } else {
                return { width: srcRatio / dstRatio, height: 1 };
            }
        } else if ((renderMode & RenderMode.FIT) == RenderMode.FIT) {
            if ((renderMode & RenderMode.KEEP_SCALE) == RenderMode.KEEP_SCALE) {
                return { width: srcWidth / dstWidth, height: srcHeight / dstHeight };
            } else {
                if (sdwRatio > sdhRatio) {
                    return { width: 1, height: dstRatio / srcRatio };
                } else {
                    return { width: srcRatio / dstRatio, height: 1 };
                }
            }
        } else {
            console.error("wrong render mode 1");
            return { width: 1, height: 1 };
        }
    } else if ((renderMode & RenderMode.WIDTH_FILL) == RenderMode.WIDTH_FILL) {
        return { width: 1, height: srcHwRatio / dstHwRatio };
    } else if ((renderMode & RenderMode.HEIGHT_FILL) == RenderMode.HEIGHT_FILL) {
        return { width: dstHwRatio / srcHwRatio, height: 1 };
    } else {
        console.error("wrong render mode 2");
        return { width: 1, height: 1 };
    }
}

function drawScene(gl, programInfo, buffers, deltaTime) {
    if (!mPlaneTextureInfo || 0 == mPlaneTextureInfo.width || 0 == mPlaneTextureInfo.height) {
        console.info("drawScene: invalid texture size");
        return;
    }

    const orthogonalRotation = (mRolling % 180.0 != 0.0)
    // 使用“裁剪后”的像素尺寸做 fitCenter：这样裁剪框框选的子区域会被重新 fitCenter 到整个 Canvas。
    // mCropUV 默认 (0,0,1,1) 时即整张图片，行为与裁剪前一致。
    const croppedSize = getCroppedTexSize();
    const rawCropW = croppedSize.width;
    const rawCropH = croppedSize.height;
    // 旋转 90/270 时显示宽高交换
    const texWidth = orthogonalRotation ? rawCropH : rawCropW;
    const texHeight = orthogonalRotation ? rawCropW : rawCropH;
    if (0 >= texWidth || 0 >= texHeight) {
        console.info("drawScene: invalid cropped size");
        return;
    }

    var viewportWidth = mViewportWidth;
    var viewportHeight = mViewportHeight;

    var pixWidth = ~~texWidth;
    var pixHeight = ~~texHeight;

    if (mDumpOneFrame) {
        // 保存时把“裁剪后子区域”按其自身像素尺寸渲染进 FBO，readback 即为框选内容（已 fitCenter 填满）。
        if (null == mDumpFBO || mDumpFBO.width != pixWidth || mDumpFBO.height != pixHeight) {
            if (null != mDumpFBO) mDumpFBO.release();
            mDumpFBO = new FrameBufferObject(gl, gl.TEXTURE2, pixWidth, pixHeight);
        }
        mDumpFBO.bind();
        gl.viewport(0, 0, pixWidth, pixHeight);

        viewportWidth = pixWidth;
        viewportHeight = pixHeight;
    }

    gl.clearColor(1.0, 1.0, 1.0, 1.0);  // Clear to black, fully opaque
    gl.clearDepth(1.0);                 // Clear everything
    gl.enable(gl.DEPTH_TEST);           // Enable depth testing
    gl.depthFunc(gl.LEQUAL);            // Near things obscure far things

    // Clear the canvas before we start drawing on it.
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Set the drawing position to the "identity" point, which is the center of the scene.
    mModelMatrix = mat4.create();
    mat4.translate(mModelMatrix,     // destination matrix
                   mModelMatrix,     // matrix to translate
                   [mTransX, mTransY, 0.0]);  // amount to translate

    mat4.rotate(mModelMatrix,  // destination matrix
                mModelMatrix,  // matrix to rotate
                mPitching,     // amount to rotate in radians
                [1, 0, 0]);    // axis to rotate around
    mat4.rotate(mModelMatrix,  // destination matrix
                mModelMatrix,  // matrix to rotate
                mYawing,       // amount to rotate in radians
                [0, 1, 0]);    // axis to rotate around

    const rollRotation = mRolling * DEGREE_TO_RADIUS;
    // mat4.scale(mModelMatrix, mModelMatrix, [1, ratio, 1]);   // 预补偿
    mat4.rotate(mModelMatrix, 
                mModelMatrix,
                rollRotation,
                [0, 0, 1]);
    // mat4.scale(mModelMatrix, mModelMatrix, [1, 1 / ratio, 1]);// 恢复

    const scaleType = calcScaleWithRenderMode(texWidth, texHeight, 
        viewportWidth, viewportHeight, 
        RenderMode.FULL | RenderMode.FIT);
    const scaleWidth = orthogonalRotation ? scaleType.height * mScale * mMirrorY : scaleType.width * mScale * mMirrorX;
    const scaleHeight = orthogonalRotation ? scaleType.width * mScale * mMirrorX : scaleType.height * mScale * mMirrorY;

    mat4.scale(mModelMatrix, mModelMatrix, [scaleWidth, scaleHeight, mScale]);

    // Tell WebGL how to pull out the positions from the position
    // buffer into the vertexPosition attribute.
    {
        const numComponents = 3;
        const type = gl.FLOAT;
        const normalize = false;
        const stride = 0;
        const offset = 0;
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.position);
        gl.vertexAttribPointer(
            programInfo.attribLocations.vertexPosition,
            numComponents,
            type,
            normalize,
            stride,
            offset);
        gl.enableVertexAttribArray(
            programInfo.attribLocations.vertexPosition);
    }

    // Tell WebGL how to pull out the texture coordinates from the texture 
    // coordinate buffer into the textureCoord attribute.
    {
        const numComponents = 2;
        const type = gl.FLOAT;
        const normalize = false;
        const stride = 0;
        const offset = 0;
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.uv);
        gl.vertexAttribPointer(
            programInfo.attribLocations.textureCoord,
            numComponents,
            type,
            normalize,
            stride,
            offset);
        gl.enableVertexAttribArray(
            programInfo.attribLocations.textureCoord);
    }
    
    // Tell WebGL to use our program when drawing
    gl.useProgram(programInfo.program);

    // ── Update video texture from current frame ──
    if (mIsVideoPlaying && mVideoElement && !mVideoElement.paused && mVideoElement.readyState > 1) {
        gl.bindTexture(gl.TEXTURE_2D, mPlaneTextureInfo.texture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mVideoElement);
    }

    // Specify the diffuseTexture to map onto the faces.
    // Tell WebGL we want to affect diffuseTexture unit 0
    gl.activeTexture(gl.TEXTURE0);
    // Bind the diffuseTexture to diffuseTexture unit 0
    gl.bindTexture(gl.TEXTURE_2D, mPlaneTextureInfo.texture);
    // Tell the shader we bound the diffuseTexture to diffuseTexture unit 0
    gl.uniform1i(programInfo.uniformLocations.uTextureHandle, 0);

    if (null != mLutTextureInfo && mLutTextureInfo.width > 0 && mLutTextureInfo.height > 0) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, mLutTextureInfo.texture);
        gl.uniform1i(programInfo.uniformLocations.uLutTextureHandle, 1);
        gl.uniform1f(programInfo.uniformLocations.uTileSizeHandle, 8.0);
        gl.uniform2f(programInfo.uniformLocations.uLutSizeHandle, mLutTextureInfo.width, mLutTextureInfo.height);
    }

    // Set the shader uniforms
    gl.uniformMatrix4fv(
        programInfo.uniformLocations.uProjectionMatrixHandle,
        false, mProjectionMatrix);
    gl.uniformMatrix4fv(
        programInfo.uniformLocations.uViewMatrixHandle,
        false, mViewMatrix);
    gl.uniformMatrix4fv(
        programInfo.uniformLocations.uModelMatrixHandle,
        false, mModelMatrix);
    
    const tempMatrix = mat4.create();
    mat4.multiply(tempMatrix, mViewMatrix, mModelMatrix);
    mat4.multiply(mMvpMatrix, mProjectionMatrix, tempMatrix);
    updateHtmlMvpMatrixByRender();

    const offset = 0;
    gl.drawArrays(gl.TRIANGLE_STRIP, offset, mVertices.length / 3);

    gl.disableVertexAttribArray(programInfo.attribLocations.vertexPosition);
    gl.disableVertexAttribArray(programInfo.attribLocations.textureCoord);

    // 处于裁剪模式时绘制裁剪框（保存到 FBO 时不绘制，避免边框写进导出图）
    if (isCropping && !mDumpOneFrame) {
        drawCropBox(gl);
    }

    if (mDumpOneFrame) {
        mDumpOneFrame = false;
        gl.viewport(0, 0, mViewportWidth, mViewportHeight); // 恢复

        if (null != mDumpFBO) {
            const pixels = new Uint8Array(pixWidth * pixHeight * 4);
            // FBO 尺寸即裁剪后子区域尺寸，从 (0,0) 读取整幅即可
            gl.readPixels(0, 0, pixWidth, pixHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

            mDumpFBO.unbind();

            // 创建临时canvas处理图像数据
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = pixWidth;
            tempCanvas.height = pixHeight;
            const tempCtx = tempCanvas.getContext('2d');
            
            // 将像素数据放入ImageData
            const imageData = tempCtx.createImageData(pixWidth, pixHeight);
            if (imageData.data.length === pixels.length) { 
                imageData.data.set(pixels);
            } else {
                console.error("Mismatch between imageData size and pixels size.");
                return ;
            }
            tempCtx.putImageData(imageData, 0, 0);
            
            // 翻转Y轴(WebGL坐标系与canvas不同)
            tempCtx.scale(1, -1);
            tempCtx.drawImage(tempCanvas, 0, -pixHeight);
            
            // 转换为数据URL并触发下载
            tempCanvas.toBlob((blob) => {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'webgl-render.png';
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            }, 'image/png');
        }
    }
}

// 用 GL 绘制裁剪框：细边框 + 四角加粗折线 + 四边中心加粗线（参考 CropperOverlayView 的表现）。
// WebGL 的 lineWidth 多数浏览器只支持 1px，无法画粗线，因此这里把每条线段展开成一个矩形（两个三角形）绘制。
function drawCropBox(gl) {
    // 裁剪框像素矩形（用于按屏幕像素设定线宽）
    const r = cropBoxToPixelRect();
    const bw = r.right - r.left;
    const bh = r.bottom - r.top;
    if (!(bw > 0) || !(bh > 0)) return;

    const W = mViewportWidth, H = mViewportHeight;
    // 像素 → NDC 换算
    const pxToNdcX = (px) => px / W * 2.0 - 1.0;
    const pyToNdcY = (py) => 1.0 - py / H * 2.0;
    // 线宽（像素）对应的 NDC 半宽
    const halfNdcX = (widthPx) => widthPx / W;   // (widthPx/2)/W*2
    const halfNdcY = (widthPx) => widthPx / H;

    // 裁剪框四边（像素坐标）
    const L = r.left, T = r.top, R = r.right, B = r.bottom;

    const verts = [];
    // 添加一个轴对齐矩形（像素坐标）到顶点数组（两个三角形）
    function addRectPx(x0, y0, x1, y1) {
        const nx0 = pxToNdcX(Math.min(x0, x1)), nx1 = pxToNdcX(Math.max(x0, x1));
        const ny0 = pyToNdcY(Math.max(y0, y1)), ny1 = pyToNdcY(Math.min(y0, y1));
        verts.push(nx0, ny0, 0, nx1, ny0, 0, nx0, ny1, 0,
                   nx0, ny1, 0, nx1, ny0, 0, nx1, ny1, 0);
    }
    // 水平粗线段：中心线 y，端点 x0..x1，线宽 thick 像素
    function addHLine(x0, x1, y, thick) { addRectPx(x0, y - thick / 2, x1, y + thick / 2); }
    // 竖直粗线段：中心线 x，端点 y0..y1，线宽 thick 像素
    function addVLine(x, y0, y1, thick) { addRectPx(x - thick / 2, y0, x + thick / 2, y1); }

    const THIN = 2;     // 细边框
    const THICK = 6;    // 角/边中心加粗线
    const cornerLen = Math.min(30, bw / 2, bh / 2);
    const edgeLen = Math.min(44, bw / 2, bh / 2);

    // 1) 细边框（四条细线，向内 0.5*THIN 使其贴合）
    addHLine(L, R, T, THIN);
    addHLine(L, R, B, THIN);
    addVLine(L, T, B, THIN);
    addVLine(R, T, B, THIN);

    // 2) 四角加粗折线
    // 左上
    addHLine(L, L + cornerLen, T, THICK); addVLine(L, T, T + cornerLen, THICK);
    // 右上
    addHLine(R - cornerLen, R, T, THICK); addVLine(R, T, T + cornerLen, THICK);
    // 左下
    addHLine(L, L + cornerLen, B, THICK); addVLine(L, B - cornerLen, B, THICK);
    // 右下
    addHLine(R - cornerLen, R, B, THICK); addVLine(R, B - cornerLen, B, THICK);

    // 3) 四边中心加粗线
    const cx = (L + R) / 2, cy = (T + B) / 2;
    addHLine(cx - edgeLen / 2, cx + edgeLen / 2, T, THICK); // 上
    addHLine(cx - edgeLen / 2, cx + edgeLen / 2, B, THICK); // 下
    addVLine(L, cy - edgeLen / 2, cy + edgeLen / 2, THICK); // 左
    addVLine(R, cy - edgeLen / 2, cy + edgeLen / 2, THICK); // 右

    // 上传并绘制
    gl.useProgram(mLineProgram.program);
    gl.disable(gl.DEPTH_TEST); // 裁剪框始终画在最上层，避免被图片 quad 的深度遮挡
    gl.bindBuffer(gl.ARRAY_BUFFER, mBuffers.cropBox);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(mLineProgram.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(mLineProgram.attribLocations.vertexPosition);

    // 深蓝色裁剪框（更清晰）
    gl.uniform4f(gl.getUniformLocation(mLineProgram.program, 'uColor'), 0.06, 0.20, 0.65, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, verts.length / 3);

    gl.disableVertexAttribArray(mLineProgram.attribLocations.vertexPosition);
    gl.enable(gl.DEPTH_TEST);
}

function updateHtmlMvpMatrixByRender() {
    document.getElementById("id_image_edit_mvpmatrix_m00").innerHTML = mMvpMatrix[0].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m01").innerHTML = mMvpMatrix[4].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m02").innerHTML = mMvpMatrix[8].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m03").innerHTML = mMvpMatrix[12].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m10").innerHTML = mMvpMatrix[1].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m11").innerHTML = mMvpMatrix[5].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m12").innerHTML = mMvpMatrix[9].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m13").innerHTML = mMvpMatrix[13].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m20").innerHTML = mMvpMatrix[2].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m21").innerHTML = mMvpMatrix[6].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m22").innerHTML = mMvpMatrix[10].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m23").innerHTML = mMvpMatrix[14].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m30").innerHTML = mMvpMatrix[3].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m31").innerHTML = mMvpMatrix[7].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m32").innerHTML = mMvpMatrix[11].toFixed(2);
    document.getElementById("id_image_edit_mvpmatrix_m33").innerHTML = mMvpMatrix[15].toFixed(2);

    // 更新信息面板
    var sizeEl = document.getElementById('id_image_size_display');
    if (sizeEl && mPlaneTextureInfo && mPlaneTextureInfo.width > 0) {
        sizeEl.textContent = mPlaneTextureInfo.width + ' × ' + mPlaneTextureInfo.height;
    }
    var scaleEl = document.getElementById('id_scale_display');
    if (scaleEl) {
        scaleEl.textContent = mScale.toFixed(2) + 'x';
    }
    var infoEl = document.getElementById('id_image_info_display');
    if (infoEl) {
        infoEl.textContent = (mPlaneTextureInfo && mPlaneTextureInfo.width > 0) ? '图片已加载' : '未加载图片';
    }
}

function onMouseWheel(event) {
    // 阻止默认滚动行为
    event.preventDefault();

    const delta = event.deltaY > 0 ? -0.1 : 0.1;

    // 已裁剪：缩放作用于采样窗口大小（放大→窗口变小看更近；缩小→窗口变大露出更多被裁内容）。
    if (mCropped) {
        zoomCropUVWindow(delta);
        return;
    }

    // 未裁剪：原缩放逻辑，最小 1.0
    if (mScale + delta < 1.0) {
        mTransX = 0.0;
        mTransY = 0.0;
    }
    mScale = Math.min(5.0, Math.max(1.0, mScale + delta));
    clampTransToTarget();

    console.log(`mScale updated: ${mScale}`);
}

// 裁剪后的缩放：只在采样窗口内缩放（mScale 恒为 1，保证保存的就是窗口内容撑满、不带白边）。
//  delta>0（放大画面）→ 采样窗口缩小（zoom in 看细节）；
//  delta<0（缩小画面）→ 采样窗口放大，但上限为基准窗口 mCropBaseUV（缩到裁剪内容填满画布即停，
//      再缩为 no-op，符合“已 fitCenter 无法再缩小”的预期），绝不越过基准找回被裁内容。
function zoomCropUVWindow(delta) {
    const baseW = mCropBaseUV.u1 - mCropBaseUV.u0;
    const baseH = mCropBaseUV.v1 - mCropBaseUV.v0;
    const winW = mCropUV.u1 - mCropUV.u0;
    const winH = mCropUV.v1 - mCropUV.v0;

    const cx = (mCropUV.u0 + mCropUV.u1) / 2.0;
    const cy = (mCropUV.v0 + mCropUV.v1) / 2.0;
    const factor = 1.0 - delta;
    // 窗口上限=基准窗口大小（不能扩到基准之外），下限=基准的 10%
    let newW = Math.min(baseW, Math.max(baseW * 0.1, winW * factor));
    let newH = Math.min(baseH, Math.max(baseH * 0.1, winH * factor));
    // clamp 到基准窗口范围内（不越过 mCropBaseUV 边界，避免找回被裁内容）
    let u0 = cx - newW / 2.0, v0 = cy - newH / 2.0;
    u0 = Math.min(mCropBaseUV.u1 - newW, Math.max(mCropBaseUV.u0, u0));
    v0 = Math.min(mCropBaseUV.v1 - newH, Math.max(mCropBaseUV.v0, v0));
    mCropUV = { u0: u0, v0: v0, u1: u0 + newW, v1: v0 + newH };
    updateTexCoordBuffer(mGl);
}

function onMouseDoubleClick(event) {
    // 已裁剪时用采样窗口缩放（双击放大/复位），不改 mScale 以免破坏 fitCenter
    if (mCropped) {
        zoomCropUVWindow((mCropUV.u1 - mCropUV.u0) > 0.6 ? 0.4 : -0.6);
        return;
    }
    // 切换 mScale 的值
    if (mScale !== 3.0) {
        mScale = 3.0;
    } else {
        mScale = 1.0;
    }

    console.log(`mScale updated on double-click: ${mScale}`);
}

function onMouseDown(event) {
    // 裁剪模式下：靠近裁剪框的边/角 → 调整裁剪框；点在中间区域 → 落到图片拖动（纠正裁剪位置）
    if (isCropping) {
        const p = eventToCanvasPixel(event);
        const edge = getCropBoxDragMode(p.x, p.y);
        if (edge) {
            isDraggingCropBox = true;
            cropDragMode = edge;
            mLastMouseX = event.clientX;
            mLastMouseY = event.clientY;
            return;
        }
    }
    // 拖动图片（放大后可平移以纠正裁剪位置，参考 GLTexturePreviewView.handleTranslate）
    mIsDragging = true;
    mLastMouseX = event.clientX;
    mLastMouseY = event.clientY;
}

function onMouseMove(event) {
    if (isDraggingCropBox) {
        handleCropBoxDrag(event);
    } else if (mIsDragging) {
        // 裁剪模式/已裁剪时允许拖动（移动采样窗口露出被裁内容）；非裁剪未裁剪则需放大
        if (isCropping || mCropped || mScale > 1.0) {
            handleImageDrag(event);
        }
    }

    // 更新鼠标位置
    mLastMouseX = event.clientX;
    mLastMouseY = event.clientY;
}

function onMouseUp(event) {
    const wasDraggingCropBox = isDraggingCropBox;
    mIsDragging = false; // 停止拖动
    isDraggingCropBox = false;
    cropDragMode = null;

    // 裁剪框拖动结束：把框住的部分重新 fitCenter 到整个 Canvas（参考 EditCropRotateState 的 onBoxChanged(finished)）
    if (wasDraggingCropBox) {
        applyCrop();
    }
}

// 把鼠标事件换算成 canvas 内部像素坐标（考虑 CSS 缩放），与 mViewportWidth/Height 同一坐标系
function eventToCanvasPixel(event) {
    const canvas = document.querySelector("#glcanvas");
    const rect = canvas.getBoundingClientRect();
    const scaleX = mViewportWidth / (rect.width || mViewportWidth);
    const scaleY = mViewportHeight / (rect.height || mViewportHeight);
    return {
        x: (event.clientX - rect.left) * scaleX,
        y: (event.clientY - rect.top) * scaleY
    };
}

// 处理裁剪框边/角拖动（像素空间），限制在显示图片矩形内、并保证最小尺寸。
function handleCropBoxDrag(event) {
    const p = eventToCanvasPixel(event);
    const px = p.x, py = p.y;

    const bound = displayPixelRect();
    const r = cropBoxToPixelRect();
    const MIN = 40; // 最小像素尺寸

    // clamp 触点到显示范围内
    const cx = Math.min(bound.right, Math.max(bound.left, px));
    const cy = Math.min(bound.bottom, Math.max(bound.top, py));

    switch (cropDragMode) {
        case 'resize-left': r.left = Math.min(cx, r.right - MIN); break;
        case 'resize-right': r.right = Math.max(cx, r.left + MIN); break;
        case 'resize-top': r.top = Math.min(cy, r.bottom - MIN); break;
        case 'resize-bottom': r.bottom = Math.max(cy, r.top + MIN); break;
        case 'resize-top-left': r.left = Math.min(cx, r.right - MIN); r.top = Math.min(cy, r.bottom - MIN); break;
        case 'resize-top-right': r.right = Math.max(cx, r.left + MIN); r.top = Math.min(cy, r.bottom - MIN); break;
        case 'resize-bottom-left': r.left = Math.min(cx, r.right - MIN); r.bottom = Math.max(cy, r.top + MIN); break;
        case 'resize-bottom-right': r.right = Math.max(cx, r.left + MIN); r.bottom = Math.max(cy, r.top + MIN); break;
    }

    setCropBoxFromPixelRect(r);
    updateCropBoxBuffer(mGl, cropBox);
}

function handleImageDrag(event) {
    if (!mIsDragging) return;

    // 计算鼠标移动的距离
    const deltaX = event.clientX - mLastMouseX;
    const deltaY = event.clientY - mLastMouseY;

    // 已裁剪(mCropUV 为子区域)时：拖动 = 移动“采样窗口”在完整纹理内的位置，
    // 从而把被裁掉的相邻内容重新露出来（而不是在已固定子区域内平移露背景）。
    if (mCropped) {
        panCropUVWindow(deltaX, deltaY);
        return;
    }

    if (!isCropping && mScale <= 1.0) return; // 非裁剪、未放大、未裁剪：不平移
    const displayedImgSize = getDisplayedImageSize();
    if (displayedImgSize.displayWidth <= 0 || displayedImgSize.displayHeight <= 0) {
        console.warn("Image size is zero, cannot drag.");
        return;
    }

    mTransX += deltaX / mViewportWidth * 2;  // 转换为 OpenGL 坐标
    mTransY -= deltaY / mViewportHeight * 2;  // Y 轴方向需要反转

    clampTransToTarget();
}

// 平移 mCropUV 采样窗口在完整纹理 [0,1] 内的位置（保持窗口宽高不变），露出被裁掉的相邻内容。
// screenDX/DY 为屏幕像素位移（右/下为正）。图片往左拖(dx<0) → 窗口右移露出右侧内容。
function panCropUVWindow(screenDX, screenDY) {
    const size = getDisplayedImageSize();
    if (size.displayWidth <= 0 || size.displayHeight <= 0) return;
    const winW = mCropUV.u1 - mCropUV.u0; // 窗口在完整纹理 U 上的宽度
    const winH = mCropUV.v1 - mCropUV.v0;

    // 屏幕像素 → 窗口内比例 → 完整纹理 UV 位移。往左拖露右边 ⇒ u 增大，故取 -screenDX。
    // 屏幕 displayWidth 像素对应窗口 winW 的 U 跨度。
    let dU = -screenDX / size.displayWidth * winW;
    // 屏幕 y 向下；纹理 v 方向与顶点映射相关：本工程 UNPACK_FLIP_Y，往上拖(dy<0)露下方 ⇒ v 增大。
    let dV = screenDY / size.displayHeight * winH;

    // 旋转/镜像方向映射
    const rot = ((mRolling % 360) + 360) % 360;
    if (rot === 90) { const t = dU; dU = dV; dV = -t; }
    else if (rot === 180) { dU = -dU; dV = -dV; }
    else if (rot === 270) { const t = dU; dU = -dV; dV = t; }
    if (mMirrorX < 0) dU = -dU;
    if (mMirrorY < 0) dV = -dV;

    // 平移窗口并 clamp 到 [0,1]（保持窗口宽高，防止超出完整纹理露白）
    let u0 = mCropUV.u0 + dU;
    let v0 = mCropUV.v0 + dV;
    u0 = Math.min(1.0 - winW, Math.max(0.0, u0));
    v0 = Math.min(1.0 - winH, Math.max(0.0, v0));
    mCropUV = { u0: u0, v0: v0, u1: u0 + winW, v1: v0 + winH };
    updateTexCoordBuffer(mGl);
}

// 把 mTransX/mTransY 约束到“图片始终完全覆盖目标矩形”（裁剪模式=裁剪框，否则=整个视口）。
// 图片比目标大出来的部分即可平移的范围，绕目标中心 clamp。这样裁剪框内永远是图片、不露空白，
// 且图片比框大时可在框内滑动露出不同部分（参考 GLTexturePreviewView.clampPositionToCropBox）。
function clampTransToTarget() {
    const size = getDisplayedImageSize();
    if (size.displayWidth <= 0 || size.displayHeight <= 0) return;
    const scaledW = size.displayWidth * mScale;
    const scaledH = size.displayHeight * mScale;

    let targetW = mViewportWidth, targetH = mViewportHeight;
    let targetCX = 0.0, targetCY = 0.0; // 目标矩形中心（NDC）
    if (isCropping) {
        const r = cropBoxToPixelRect();
        targetW = r.right - r.left;
        targetH = r.bottom - r.top;
        targetCX = ((r.left + r.right) / 2.0) / mViewportWidth * 2.0 - 1.0;
        targetCY = 1.0 - ((r.top + r.bottom) / 2.0) / mViewportHeight * 2.0;
    }

    // 可平移半幅范围（NDC）：图片比目标大出来的部分 / 2，换算到 NDC。
    // 若图片比目标小（range<0），则锁定到目标中心，避免露白。
    const rangeX = (scaledW - targetW) / mViewportWidth;
    const rangeY = (scaledH - targetH) / mViewportHeight;
    if (rangeX <= 0) {
        mTransX = targetCX;
    } else {
        mTransX = Math.min(targetCX + rangeX, Math.max(targetCX - rangeX, mTransX));
    }
    if (rangeY <= 0) {
        mTransY = targetCY;
    } else {
        mTransY = Math.min(targetCY + rangeY, Math.max(targetCY - rangeY, mTransY));
    }
}

// 计算“整张当前显示内容”对应的裁剪框（NDC [-1,1]），即 fitCenter 后的图片矩形。
// 依赖 getDisplayedImageSize（已考虑裁剪子区域 + 旋转 90/270 的宽高交换）。
function computeFullDisplayCropBox() {
    const displayedImgSize = getDisplayedImageSize();
    return {
        x: -displayedImgSize.displayWidth / mViewportWidth,
        y: -displayedImgSize.displayHeight / mViewportHeight,
        width: 2.0 * displayedImgSize.displayWidth / mViewportWidth,
        height: 2.0 * displayedImgSize.displayHeight / mViewportHeight
    };
}

// 裁剪 / 还原按钮入口：
//  - 已裁剪(mCropped)时按钮语义为“还原”，点击恢复到最初框选整张图片的状态；
//  - 未裁剪且未进入裁剪：进入裁剪模式，裁剪框覆盖整张显示图片；
//  - 未裁剪但已在裁剪模式：取消裁剪模式。
function toggleCrop(event) {
    if (mCropped) {
        resetCrop();
        return;
    }

    isCropping = !isCropping; // 切换裁剪模式
    if (isCropping) {
        // 进入裁剪：复位缩放/平移，让当前显示内容恰好是 fitCenter 矩形，裁剪框贴合该矩形
        mScale = 1.0;
        mTransX = 0.0;
        mTransY = 0.0;
        cropBox = computeFullDisplayCropBox();
        initCropBox = { ...cropBox };
        updateCropBoxBuffer(mGl, cropBox);
        console.log("Crop mode enabled:", cropBox);
    } else {
        console.log("Crop mode disabled");
    }
    updateCropButtonUI();
}

// 把当前裁剪框框住的部分提交为新的显示子区域，并 fitCenter 到整个 Canvas。
// 通过 MVP 逆变换把裁剪框 NDC 角点反算回原始纹理 UV，因此自动兼容旋转/镜像/缩放/平移。
function applyCrop() {
    if (!mPlaneTextureInfo || mPlaneTextureInfo.width <= 0) return;

    // 与整图裁剪框几乎一致则视为“未改变”，不提交
    const full = computeFullDisplayCropBox();
    const eps = 0.001;
    if (Math.abs(cropBox.x - full.x) < eps && Math.abs(cropBox.y - full.y) < eps &&
        Math.abs(cropBox.width - full.width) < eps && Math.abs(cropBox.height - full.height) < eps) {
        return;
    }

    const invMvp = mat4.create();
    if (!mat4.invert(invMvp, mMvpMatrix)) {
        console.error("applyCrop: MVP not invertible");
        return;
    }

    // 裁剪框四角(NDC) -> quad 局部坐标[-1,1] -> 当前纹理 UV 子区域内的比例 -> 原始纹理 UV
    const du = mCropUV.u1 - mCropUV.u0;
    const dv = mCropUV.v1 - mCropUV.v0;
    const corners = [
        [cropBox.x, cropBox.y],
        [cropBox.x + cropBox.width, cropBox.y],
        [cropBox.x, cropBox.y + cropBox.height],
        [cropBox.x + cropBox.width, cropBox.y + cropBox.height]
    ];
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const [nx, ny] of corners) {
        const local = vec4.fromValues(nx, ny, 0.0, 1.0);
        vec4.transformMat4(local, local, invMvp);
        const w = local[3] !== 0 ? local[3] : 1.0;
        const fx = Math.min(1.0, Math.max(0.0, (local[0] / w + 1.0) / 2.0));
        const fy = Math.min(1.0, Math.max(0.0, (local[1] / w + 1.0) / 2.0));
        const u = mCropUV.u0 + fx * du;
        const v = mCropUV.v0 + fy * dv;
        uMin = Math.min(uMin, u); uMax = Math.max(uMax, u);
        vMin = Math.min(vMin, v); vMax = Math.max(vMax, v);
    }

    if (uMax - uMin < 1e-4 || vMax - vMin < 1e-4) {
        console.warn("applyCrop: crop region too small, ignored");
        return;
    }

    mCropUV = { u0: uMin, v0: vMin, u1: uMax, v1: vMax };
    mCropBaseUV = { u0: uMin, v0: vMin, u1: uMax, v1: vMax }; // 记录基准窗口（平移/缩放上限）
    updateTexCoordBuffer(mGl);

    // 子区域 fitCenter 填满 Canvas：复位缩放/平移（旋转、镜像保持）
    mScale = 1.0;
    mTransX = 0.0;
    mTransY = 0.0;
    mCropped = true;

    // 重新把裁剪框贴合到新的整幅显示矩形，方便继续二次裁剪
    cropBox = computeFullDisplayCropBox();
    initCropBox = { ...cropBox };
    updateCropBoxBuffer(mGl, cropBox);
    updateCropButtonUI();
    console.log("Crop applied, mCropUV =", mCropUV);
}

// 还原到最初框选整张图片的状态
function resetCrop() {
    mCropUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };
    mCropBaseUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };
    updateTexCoordBuffer(mGl);
    mCropped = false;
    mScale = 1.0;
    mTransX = 0.0;
    mTransY = 0.0;
    if (isCropping) {
        cropBox = computeFullDisplayCropBox();
        initCropBox = { ...cropBox };
        updateCropBoxBuffer(mGl, cropBox);
    }
    updateCropButtonUI();
    console.log("Crop reset to full image");
}

// 根据裁剪状态更新按钮文字
function updateCropButtonUI() {
    const btn = document.getElementById('id_crop_btn');
    if (!btn) return;
    btn.textContent = mCropped ? '↺ 还原' : '✂ 裁剪';
}

// 加载新图片/视频时彻底复位裁剪状态
function resetCropStateForNewTexture() {
    isCropping = false;
    isDraggingCropBox = false;
    cropDragMode = null;
    mCropped = false;
    mCropUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };
    mCropBaseUV = { u0: 0.0, v0: 0.0, u1: 1.0, v1: 1.0 };
    if (mBuffers) updateTexCoordBuffer(mGl);
    mScale = 1.0;
    mTransX = 0.0;
    mTransY = 0.0;
    updateCropButtonUI();
}

// ── 裁剪框坐标转换（cropBox 内部用 NDC y-up；命中/绘制用 client 像素 y-down）──
// NDC → 像素矩形 {left, top, right, bottom}
function cropBoxToPixelRect() {
    const W = mViewportWidth, H = mViewportHeight;
    const left = (cropBox.x + 1.0) / 2.0 * W;
    const right = (cropBox.x + cropBox.width + 1.0) / 2.0 * W;
    // ndcY 越大越靠上 → 像素 y 越小
    const top = (1.0 - (cropBox.y + cropBox.height)) / 2.0 * H;
    const bottom = (1.0 - cropBox.y) / 2.0 * H;
    return { left, top, right, bottom };
}

// 像素矩形 → 写回 cropBox(NDC)
function setCropBoxFromPixelRect(r) {
    const W = mViewportWidth, H = mViewportHeight;
    const nxL = r.left / W * 2.0 - 1.0;
    const nxR = r.right / W * 2.0 - 1.0;
    const nyTop = 1.0 - r.top / H * 2.0;      // 上边 → 较大 ndcY
    const nyBottom = 1.0 - r.bottom / H * 2.0; // 下边 → 较小 ndcY
    cropBox.x = nxL;
    cropBox.y = nyBottom;
    cropBox.width = nxR - nxL;
    cropBox.height = nyTop - nyBottom;
}

// 当前图片在屏幕上的实际显示矩形（像素，含缩放 mScale 和平移 mTransX/Y），用于约束裁剪框不超出图片
function displayPixelRect() {
    const size = getDisplayedImageSize();
    const W = mViewportWidth, H = mViewportHeight;
    const scaledW = size.displayWidth * mScale;
    const scaledH = size.displayHeight * mScale;
    // 图片中心像素坐标：NDC 平移 mTransX/Y 换算回像素（y 向下）
    const cxPix = (mTransX + 1.0) / 2.0 * W;
    const cyPix = (1.0 - mTransY) / 2.0 * H;
    return {
        left: cxPix - scaledW / 2.0,
        top: cyPix - scaledH / 2.0,
        right: cxPix + scaledW / 2.0,
        bottom: cyPix + scaledH / 2.0
    };
}

// 命中检测：返回拖动模式（边/角），中间区域返回 null → 交给图片拖动。
// 参考 CropperOverlayView.getActiveEdge（阈值内靠边/角才响应）。
const CROP_TOUCH_THRESHOLD = 24; // 像素
function getCropBoxDragMode(px, py) {
    const r = cropBoxToPixelRect();
    const t = CROP_TOUCH_THRESHOLD;
    const nearLeft = Math.abs(px - r.left) < t;
    const nearRight = Math.abs(px - r.right) < t;
    const nearTop = Math.abs(py - r.top) < t;
    const nearBottom = Math.abs(py - r.bottom) < t;
    // 要求整体仍在框附近（含阈值外扩），避免在远处误判
    const inX = px >= r.left - t && px <= r.right + t;
    const inY = py >= r.top - t && py <= r.bottom + t;
    if (!inX || !inY) return null;

    if (nearLeft && nearTop) return 'resize-top-left';
    if (nearRight && nearTop) return 'resize-top-right';
    if (nearLeft && nearBottom) return 'resize-bottom-left';
    if (nearRight && nearBottom) return 'resize-bottom-right';
    if (nearLeft) return 'resize-left';
    if (nearRight) return 'resize-right';
    if (nearTop) return 'resize-top';
    if (nearBottom) return 'resize-bottom';
    return null; // 中间区域 → 拖动图片
}


function toggleFilterOptions() {
    const filterOptions = document.getElementById('filterOptions');
    if (filterOptions.style.display == 'none' || filterOptions.style.display == '') {
        filterOptions.style.display = 'block';
    } else {
        filterOptions.style.display = 'none';
    }
}

function onFilterChange(event) {
    const selectedFilter = event.target.value;
    console.log(`Selected filter: ${selectedFilter}`);
    // 在这里添加切换滤镜的逻辑
    applyFilter(selectedFilter);
}

function applyFilter(filter) {
    if (filter == 'filter1') {
        // 如果是 filter1，不加载任何 LUT 纹理
        mLutTextureInfo = null;
        console.log('Filter 1 selected: No LUT applied.');
        // 更新 Shader 内容
        updateShaders('./shader/base.vs', './shader/base.fs');
    } else {
        // 根据滤镜类型加载对应的 LUT 图片
        let lutImagePath = '';
        switch (filter) {
            case 'filter2':
                lutImagePath = './texture/lut_yellow.png';
                break;
            case 'filter3':
                lutImagePath = './texture/lut_purple.png';
                break;
            case 'filter4':
                lutImagePath = './texture/lut_2.png';
                break;
            case 'filter5':
                lutImagePath = './texture/lut_3.png';
                break;
            case 'filter6':
                lutImagePath = './texture/lut_4.png';
                break;
            default:
                console.error(`Unknown filter: ${filter}`);
                return;
        }

        // 加载 LUT 图片并转换为纹理信息
        const image = new Image();
        image.onload = function () {
            mLutTextureInfo = loadTextureByImage(mGl, image);
            console.log(`Filter ${filter} applied: Loaded LUT from ${lutImagePath}, width = ${mLutTextureInfo.width}, 
                height = ${mLutTextureInfo.height}, lutTexId = ${mLutTextureInfo.texture}`);
        };
        image.onerror = function () {
            console.error(`Failed to load LUT image: ${lutImagePath}`);
        };
        image.src = lutImagePath;
        
        // 更新 Shader 内容
        updateShaders('./shader/base.vs', './shader/filter/lut/lut_filter.fs');
    }
}

function updateShaders(vertexShaderPath, fragmentShaderPath) {
    // 加载顶点着色器
    const vertexShaderPromise = fetch(vertexShaderPath)
        .then(response => {
            if (!response.ok) {
                throw new Error(`Failed to load vertex shader: ${vertexShaderPath}`);
            }
            return response.text();
        })
        .then(vertexShaderCode => {
            document.getElementById('id_vertex_shader').value = vertexShaderCode;
            console.log(`Vertex shader updated from ${vertexShaderPath}`);
        })
        .catch(error => console.error(error));

    // 加载片段着色器
    const fragmentShaderPromise = fetch(fragmentShaderPath)
        .then(response => {
            if (!response.ok) {
                throw new Error(`Failed to load fragment shader: ${fragmentShaderPath}`);
            }
            return response.text();
        })
        .then(fragmentShaderCode => {
            document.getElementById('id_fragment_shader').value = fragmentShaderCode;
            console.log(`Fragment shader updated from ${fragmentShaderPath}`);
        })
        .catch(error => console.error(error));

    // 等待两个 Shader 文件都加载完成后调用 updateShader()
    Promise.all([vertexShaderPromise, fragmentShaderPromise])
    .then(() => {
        console.log('Both shaders loaded, updating shader program...');
        updateShader(); // 调用 updateShader 函数
    })
    .catch(error => console.error('Error loading shaders:', error));
}

function loadLineShadersByPath(vertexShaderPath, fragmentShaderPath) {
    // 加载顶点着色器（返回实际代码）
    const vertexShaderPromise = fetch(vertexShaderPath)
        .then(response => {
            if (!response.ok) throw new Error(`Failed to load vertex shader: ${vertexShaderPath}`);
            return response.text();
        })
        .then(vertexShaderCode => {
            console.log(`Vertex shader loaded from ${vertexShaderPath}`);
            return vertexShaderCode;
        })
        .catch(error => {
            console.error('Vertex shader load error:', error);
            throw error; // 重新抛出以中断Promise.all
        });

    // 加载片段着色器（返回实际代码）
    const fragmentShaderPromise = fetch(fragmentShaderPath)
        .then(response => {
            if (!response.ok) throw new Error(`Failed to load fragment shader: ${vertexShaderPath}`);
            return response.text();
        })
        .then(fragmentShaderCode => {
            console.log(`Fragment shader loaded from ${fragmentShaderPath}`);
            return fragmentShaderCode;
        })
        .catch(error => {
            console.error('Fragment shader load error:', error);
            throw error;
        });

    // 合并处理
    Promise.all([vertexShaderPromise, fragmentShaderPromise])
        .then(([vsSource, fsSource]) => {
            console.log('Both shaders loaded successfully');
            
            const vertexShader = loadShader(mGl, mGl.VERTEX_SHADER, vsSource);
            const fragmentShader = loadShader(mGl, mGl.FRAGMENT_SHADER, fsSource);

            const shaderProgram = mGl.createProgram();
            mGl.attachShader(shaderProgram, vertexShader);
            mGl.attachShader(shaderProgram, fragmentShader);
            mGl.linkProgram(shaderProgram);

            if (!mGl.getProgramParameter(shaderProgram, mGl.LINK_STATUS)) {
                throw new Error(`Shader link failed: ${mGl.getProgramInfoLog(shaderProgram)}`);
            }

            mLineProgram = {
                program: shaderProgram,
                attribLocations: {
                    vertexPosition: mGl.getAttribLocation(shaderProgram, 'aPosition')
                },
                uniformLocations: {
                    uProjectionMatrixHandle: mGl.getUniformLocation(shaderProgram, 'uColor')
                }
            };
        })
        .catch(error => {
            console.error('Shader initialization failed:', error);
            throw error; // 允许外部继续处理错误
        });
}

// 计算 fitCenter 后的图片实际显示尺寸（分辨率）
// 基于当前裁剪子区域(mCropUV)的像素尺寸，并考虑旋转 90/270 的宽高交换。
function getDisplayedImageSize() {
    const viewAspect = mViewportWidth / (mViewportHeight > 0 ? mViewportHeight : 1);

    let cropW = 1, cropH = 1;
    if (mPlaneTextureInfo && mPlaneTextureInfo.width > 0 && mPlaneTextureInfo.height > 0) {
        cropW = (mCropUV.u1 - mCropUV.u0) * mPlaneTextureInfo.width;
        cropH = (mCropUV.v1 - mCropUV.v0) * mPlaneTextureInfo.height;
    }
    // 旋转 90/270 时显示宽高交换
    const orthogonalRotation = (mRolling % 180.0 != 0.0);
    if (orthogonalRotation) {
        const tmp = cropW; cropW = cropH; cropH = tmp;
    }
    const imageAspect = cropW / (cropH > 0 ? cropH : 1);

    let displayWidth, displayHeight;
    if (imageAspect > viewAspect) {
        displayWidth = mViewportWidth;
        displayHeight = mViewportWidth / imageAspect;
    } else {
        displayWidth = mViewportHeight * imageAspect;
        displayHeight = mViewportHeight;
    }

    return { displayWidth, displayHeight };
}

// 将屏幕坐标转换为 OpenGL 世界坐标 [-1, 1]
function screenToWorld(dx, dy) {
    if (mViewportWidth <= 0 || mViewportHeight <= 0) {
        return { x: 0.0, y: 0.0 };
    }
    const screenCenterX = mViewportWidth / 2.0;
    const screenCenterY = mViewportHeight / 2.0;
    return {
        x: (dx - screenCenterX) / screenCenterX,
        y: (screenCenterY - dy) / screenCenterY
    };
}

function initImageEditBlog() {
    if (null == mUIImageEdit) {
        mUIImageEdit = document.getElementById("id_image_edit_blog");
        // 将内容放入 .card__body 子元素
        var cardBody = mUIImageEdit.querySelector('.card__body');
        if (!cardBody) {
            cardBody = document.createElement('div');
            cardBody.className = 'card__body';
            mUIImageEdit.appendChild(cardBody);
        }
        var markdownReader = new XMLHttpRequest();
        markdownReader.open('get', './blog/imageEdit.md', false);
        markdownReader.send();

        let convertor = new showdown.Converter();
        let htmlContent = convertor.makeHtml(markdownReader.responseText);
        cardBody.innerHTML = htmlContent;
    }
    mUIImageEdit.style.display = 'block';
}

// ============================================================
// AI 图片编辑 (Agnes Image 2.1 Flash)
// ============================================================

var mLastOriginalImageUrl = null;  // 调用 API 前截取的原始图像
var mLastAiResultUrl = null;      // API 返回的结果图像
var mLastAiResultWidth = 0;
var mLastAiResultHeight = 0;

/**
 * 获取当前 WebGL 纹理的原始数据作为 Data URI
 */
function captureCanvasDataUrl() {
    if (mPlaneTextureInfo && mPlaneTextureInfo.width > 0 && mPlaneTextureInfo.height > 0) {
        // 使用裁剪后的子区域像素尺寸；uv 缓冲已是裁剪子区域，identity 矩阵下即导出该区域
        const croppedSize = getCroppedTexSize();
        const texWidth = Math.max(1, ~~croppedSize.width);
        const texHeight = Math.max(1, ~~croppedSize.height);

        if (null == mDumpFBO || mDumpFBO.width != texWidth || mDumpFBO.height != texHeight) {
            if (null != mDumpFBO) mDumpFBO.release();
            mDumpFBO = new FrameBufferObject(mGl, mGl.TEXTURE2, texWidth, texHeight);
        }
        mDumpFBO.bind();
        mGl.viewport(0, 0, texWidth, texHeight);

        mGl.clearColor(1.0, 1.0, 1.0, 1.0);
        mGl.clearDepth(1.0);
        mGl.enable(mGl.DEPTH_TEST);
        mGl.depthFunc(mGl.LEQUAL);
        mGl.clear(mGl.COLOR_BUFFER_BIT | mGl.DEPTH_BUFFER_BIT);

        mGl.useProgram(mProgram.program);

        {
            const n = 3, type = mGl.FLOAT, normalize = false, stride = 0, off = 0;
            mGl.bindBuffer(mGl.ARRAY_BUFFER, mBuffers.position);
            mGl.vertexAttribPointer(mProgram.attribLocations.vertexPosition, n, type, normalize, stride, off);
            mGl.enableVertexAttribArray(mProgram.attribLocations.vertexPosition);
        }
        {
            const n = 2, type = mGl.FLOAT, normalize = false, stride = 0, off = 0;
            mGl.bindBuffer(mGl.ARRAY_BUFFER, mBuffers.uv);
            mGl.vertexAttribPointer(mProgram.attribLocations.textureCoord, n, type, normalize, stride, off);
            mGl.enableVertexAttribArray(mProgram.attribLocations.textureCoord);
        }

        mGl.activeTexture(mGl.TEXTURE0);
        mGl.bindTexture(mGl.TEXTURE_2D, mPlaneTextureInfo.texture);
        mGl.uniform1i(mProgram.uniformLocations.uTextureHandle, 0);

        const identity = mat4.create();
        mGl.uniformMatrix4fv(mProgram.uniformLocations.uProjectionMatrixHandle, false, identity);
        mGl.uniformMatrix4fv(mProgram.uniformLocations.uViewMatrixHandle, false, identity);
        mGl.uniformMatrix4fv(mProgram.uniformLocations.uModelMatrixHandle, false, identity);

        mGl.drawArrays(mGl.TRIANGLE_STRIP, 0, mVertices.length / 3);

        mGl.disableVertexAttribArray(mProgram.attribLocations.vertexPosition);
        mGl.disableVertexAttribArray(mProgram.attribLocations.textureCoord);

        const pixels = new Uint8Array(texWidth * texHeight * 4);
        mGl.readPixels(0, 0, texWidth, texHeight, mGl.RGBA, mGl.UNSIGNED_BYTE, pixels);

        mDumpFBO.unbind();
        mGl.viewport(0, 0, mViewportWidth, mViewportHeight);

        const c = document.createElement('canvas');
        c.width = texWidth; c.height = texHeight;
        const ctx = c.getContext('2d');
        const id = ctx.createImageData(texWidth, texHeight);
        id.data.set(pixels);
        ctx.putImageData(id, 0, 0);
        ctx.scale(1, -1);
        ctx.drawImage(c, 0, -texHeight);

        return c.toDataURL('image/png');
    }

    try { return document.getElementById('glcanvas').toDataURL('image/png'); }
    catch (e) { console.error('captureCanvasDataUrl failed:', e); return null; }
}

/**
 * 将 API 返回的 base64 结果展示到对比面板
 */
function showAiResultInPanel(base64Data, origW, origH, aiW, aiH) {
    mLastAiResultUrl = 'data:image/png;base64,' + base64Data;
    mLastAiResultWidth = aiW;
    mLastAiResultHeight = aiH;

    document.getElementById('id_ai_before_img').src = mLastOriginalImageUrl;
    document.getElementById('id_ai_before_info').textContent = origW + ' × ' + origH;

    document.getElementById('id_ai_after_img').src = mLastAiResultUrl;
    document.getElementById('id_ai_after_info').textContent = aiW + ' × ' + aiH;

    document.getElementById('id_ai_result').classList.add('is-visible');
}

/**
 * 应用 AI 结果到画布
 */
function applyAiResult() {
    if (!mLastAiResultUrl) return;
    const img = new Image();
    img.onload = function () {
        stopVideoPlayback();
        mPlaneTextureInfo = loadTextureByImage(mGl, img);
        mScale = 1.0; mTransX = 0; mTransY = 0;
        mPitching = 0; mYawing = 0; mRolling = 0;
        resetCropStateForNewTexture();
        discardAiResult();
    };
    img.onerror = function () {
        alert('加载 AI 结果到画布失败');
    };
    img.src = mLastAiResultUrl;
}

/**
 * 放弃 AI 结果
 */
function discardAiResult() {
    document.getElementById('id_ai_result').classList.remove('is-visible');
    mLastAiResultUrl = null;
}

/**
 * 模式切换
 */
function onAiModeChange() {
    var mode = document.getElementById('id_ai_mode').value;
    var row = document.getElementById('id_ai_size_row');
    row.style.display = (mode === 'txt2img') ? 'block' : 'none';
}

/**
 * 按钮加载态
 */
function setButtonLoading(loading) {
    var btn = document.getElementById('id_ai_submit_btn');
    if (loading) {
        btn.classList.add('is-loading');
        btn.disabled = true;
    } else {
        btn.classList.remove('is-loading');
        btn.disabled = false;
    }
}

/**
 * 状态栏
 */
function setStatus(msg, type) {
    var el = document.getElementById('id_ai_status');
    el.textContent = msg;
    el.className = 'ai-status';
    el.style.display = 'block';
    if (type === 'error') el.classList.add('is-error');
    if (type === 'success') el.classList.add('is-success');
}

/**
 * 主入口：调用 Agnes Image 2.1 Flash API
 */
function editWithAI() {
    var apiKey = document.getElementById('id_api_key').value.trim();
    var prompt = document.getElementById('id_ai_prompt').value.trim();
    var mode = document.getElementById('id_ai_mode').value;
    var size = document.getElementById('id_ai_size').value;

    if (!apiKey) { alert('请输入 API Key'); return; }
    if (!prompt) { alert('请输入提示词'); return; }

    discardAiResult();

    var actualSize = size;
    if (mode === 'img2img') {
        if (!mPlaneTextureInfo || mPlaneTextureInfo.width === 0) {
            alert('图生图模式需要先加载一张图片');
            return;
        }
        actualSize = mPlaneTextureInfo.width + 'x' + mPlaneTextureInfo.height;
    }

    setButtonLoading(true);
    setStatus('正在准备...', '');

    var requestBody = {
        model: 'agnes-image-2.1-flash',
        prompt: prompt,
        size: actualSize
    };

    if (mode === 'img2img') {
        setStatus('正在截取原图 (' + actualSize + ')...', '');
        var imageDataUrl = captureCanvasDataUrl();
        if (!imageDataUrl) {
            setStatus('❌ 截取图像失败', 'error');
            setButtonLoading(false);
            return;
        }
        mLastOriginalImageUrl = imageDataUrl;
        setStatus('⏳ 正在调用 AI 模型处理...', '');
        requestBody.extra_body = {
            image: [imageDataUrl],
            response_format: 'b64_json'
        };
    } else {
        setStatus('⏳ 正在调用 AI 模型生成 (' + actualSize + ')...', '');
        requestBody.return_base64 = true;
    }

    fetch('https://apihub.agnes-ai.com/v1/images/generations', {
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + apiKey,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
    })
    .then(function (res) {
        if (!res.ok) {
            return res.json().then(function (err) { throw new Error(JSON.stringify(err)); });
        }
        return res.json();
    })
    .then(function (data) {
        setStatus('✅ 处理完成，正在加载结果...', '');
        var b64 = data.data[0].b64_json;
        if (b64) {
            var tmp = new Image();
            tmp.onload = function () {
                var ow = mPlaneTextureInfo ? mPlaneTextureInfo.width : 0;
                var oh = mPlaneTextureInfo ? mPlaneTextureInfo.height : 0;
                showAiResultInPanel(b64, ow, oh, tmp.width, tmp.height);
                setStatus('✅ 编辑完成，预览后选择"应用到画布"或"放弃"', 'success');
                setButtonLoading(false);
            };
            tmp.onerror = function () {
                setStatus('❌ 解析结果图片失败', 'error');
                setButtonLoading(false);
            };
            tmp.src = 'data:image/png;base64,' + b64;
        } else if (data.data[0].url) {
            setStatus('✅ 处理完成，正在加载...', '');
            var ow = mPlaneTextureInfo ? mPlaneTextureInfo.width : 0;
            var oh = mPlaneTextureInfo ? mPlaneTextureInfo.height : 0;
            mLastOriginalImageUrl = captureCanvasDataUrl();

            document.getElementById('id_ai_before_img').src = mLastOriginalImageUrl;
            document.getElementById('id_ai_before_info').textContent = ow + ' × ' + oh;

            var afterImg = document.getElementById('id_ai_after_img');
            afterImg.src = data.data[0].url;
            afterImg.onload = function () {
                mLastAiResultUrl = data.data[0].url;
                mLastAiResultWidth = afterImg.naturalWidth;
                mLastAiResultHeight = afterImg.naturalHeight;
                document.getElementById('id_ai_after_info').textContent = afterImg.naturalWidth + ' × ' + afterImg.naturalHeight;
                document.getElementById('id_ai_result').classList.add('is-visible');
                setStatus('✅ 编辑完成，预览后选择"应用到画布"或"放弃"', 'success');
                setButtonLoading(false);
            };
        } else {
            throw new Error('No image data in response');
        }
    })
    .catch(function (error) {
        console.error('AI Edit Error:', error);
        setStatus('❌ 处理失败: ' + error.message, 'error');
        setButtonLoading(false);
    });
}

// ============================================================
// AI 视频生成 (Agnes Video V2.0)
// ============================================================

var mVideoElement = null;        // <video>用于画布纹理的实时帧更新
var mVideoTexture = null;        // WebGL纹理对象（视频专用）
var mIsVideoPlaying = false;     // 画布当前是否正在播放视频
var mLastVideoResultUrl = null;  // API返回的MP4视频URL
var mVideoPollingTimer = null;   // 轮询定时器ID

var mLastVideoOriginalUrl = null; // API调用前截取的原始图像

/**
 * 视频模式切换（显示/隐藏提示）
 */
function onVideoModeChange() {
    var mode = document.getElementById('id_video_mode').value;
    var urlRow = document.getElementById('id_video_image_url_row');
    // 图生视频模式显示图片 URL 输入框
    urlRow.style.display = (mode === 'img2vid') ? 'block' : 'none';
}

/**
 * 设置视频按钮加载态
 */
function setVideoButtonLoading(loading) {
    var btn = document.getElementById('id_video_submit_btn');
    if (loading) {
        btn.classList.add('is-loading');
        btn.disabled = true;
    } else {
        btn.classList.remove('is-loading');
        btn.disabled = false;
    }
}

/**
 * 设置视频状态栏
 */
function setVideoStatus(msg, type) {
    var el = document.getElementById('id_video_status');
    el.textContent = msg;
    el.className = 'ai-status';
    el.style.display = 'block';
    if (type === 'error') el.classList.add('is-error');
    if (type === 'success') el.classList.add('is-success');
}

/**
 * 设置进度条
 */
function setVideoProgress(percent, text) {
    var bar = document.getElementById('id_video_progress');
    bar.classList.add('is-visible');
    document.getElementById('id_video_progress_fill').style.width = percent + '%';
    document.getElementById('id_video_progress_text').textContent = text || '';
}


/**
 * 设置分辨率参数到请求体
 */
function setResolutionParams(requestBody, resolution) {
    if (resolution === '480p') {
        requestBody.width = 854; requestBody.height = 480;
    } else if (resolution === '720p') {
        requestBody.width = 1280; requestBody.height = 720;
    } else if (resolution === '1080p') {
        requestBody.width = 1920; requestBody.height = 1080;
    }
}

/**
 * 上传 base64 图片到免费图床服务，获取公开可访问的 URL
 * 依次尝试多个服务作为备用
 */
function uploadImageToUrl(base64Data) {
    setVideoStatus('⏳ 正在上传图片到图床...', '');
    setVideoProgress(3, '上传图片中...');

    // 将 base64 转成 Blob 用于 multipart 上传
    function base64ToBlob(b64) {
        var byteChars = atob(b64);
        var byteNums = new Array(byteChars.length);
        for (var i = 0; i < byteChars.length; i++) {
            byteNums[i] = byteChars.charCodeAt(i);
        }
        var byteArray = new Uint8Array(byteNums);
        return new Blob([byteArray], {type: 'image/png'});
    }

    // 方案2: 尝试 FreeImage.Host 上传（备用）
    function tryFreeImage() {
        var formData = new FormData();
        formData.append('source', base64Data);
        formData.append('type', 'base64');
        formData.append('action', 'upload');
        return fetch('https://freeimage.host/api/1/upload?key=6d207e02198a847aa98d0a2a901485a5', {
            method: 'POST',
            body: formData
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
            if (data.status_code === 200 && data.image && data.image.url) {
                console.log('Image uploaded to FreeImage:', data.image.url);
                return data.image.url;
            }
            throw new Error('FreeImage upload failed');
        });
    }

    // 方案3: 尝试 Imgur 匿名上传（最后备用）
    function tryImgur() {
        return fetch('https://api.imgur.com/3/image', {
            method: 'POST',
            headers: {
                'Authorization': 'Client-ID 546c25a59c58ad7',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ image: base64Data, type: 'base64' })
        })
        .then(function (res) {
            if (!res.ok) throw new Error('Imgur HTTP ' + res.status);
            return res.json();
        })
        .then(function (data) {
            if (data.success && data.data && data.data.link) {
                var url = data.data.link;
                if (url.indexOf('http:') === 0) url = 'https' + url.substring(4);
                console.log('Image uploaded to Imgur:', url);
                return url;
            }
            throw new Error('Imgur upload failed');
        });
    }

    // 方案1: 尝试 SM.MS 上传（无需 API key，返回纯净图片 URL）
    function trySmms() {
        var blob = base64ToBlob(base64Data);
        var file = new File([blob], 'canvas.png', {type: 'image/png'});
        var formData = new FormData();
        formData.append('smfile', file);
        // 使用 CORS 代理
        return fetch('https://sm.ms/api/v2/upload', {
            method: 'POST',
            body: formData
        })
        .then(function (res) { return res.json(); })
        .then(function (data) {
            if (data.success && data.data && data.data.url) {
                var url = 'https://' + data.data.url;
                console.log('Image uploaded to SM.MS:', url);
                return url;
            }
            throw new Error('SM.MS upload failed');
        });
    }

    // 依次尝试：SM.MS → FreeImage → Imgur
    return trySmms()
        .catch(function (err) {
            console.warn('SM.MS upload failed:', err);
            setVideoStatus('⏳ SM.MS 上传失败，尝试 FreeImage...', '');
            return tryFreeImage();
        })
        .catch(function (err) {
            console.warn('FreeImage upload failed:', err);
            setVideoStatus('⏳ FreeImage 上传失败，尝试 Imgur...', '');
            return tryImgur();
        })
        .catch(function (err) {
            console.warn('Imgur upload failed:', err);
            throw new Error('所有图床上传失败，请手动粘贴图片 URL');
        });
}

/**
 * 捕获当前画布并填充到图片 URL 输入框
 */
function captureAndFillImageUrl() {
    var dataUrl = captureCanvasDataUrl();
    if (!dataUrl) {
        alert('无法截取当前画布');
        return;
    }
    setVideoStatus('⏳ 正在上传图片到图床...', '');
    setVideoProgress(3, '上传中...');

    var rawBase64 = dataUrl;
    if (rawBase64.indexOf('base64,') > 0) {
        rawBase64 = rawBase64.substring(rawBase64.indexOf('base64,') + 7);
    }

    uploadImageToUrl(rawBase64)
        .then(function (url) {
            document.getElementById('id_video_image_url').value = url;
            setVideoStatus('✅ 图片已上传，URL 已填入输入框 ✅ 可点击「生成视频」继续', 'success');
            setVideoProgress(100, '✅ 上传完成');
            setTimeout(function () {
                document.getElementById('id_video_status').style.display = 'none';
                document.getElementById('id_video_progress').classList.remove('is-visible');
            }, 5000);
        })
        .catch(function (err) {
            setVideoStatus('❌ ' + err.message, 'error');
            setVideoProgress(0, '❌ 上传失败');
        });
}

/**
 * 主入口：调用 Agnes Video V2.0 API 生成视频
 */
function generateVideo() {
    var apiKey = document.getElementById('id_api_key').value.trim();
    var prompt = document.getElementById('id_video_prompt').value.trim();
    var mode = document.getElementById('id_video_mode').value;
    var numFrames = parseInt(document.getElementById('id_video_duration').value);
    var resolution = document.getElementById('id_video_resolution').value;

    if (!apiKey) { alert('请输入 API Key'); return; }
    if (!prompt) { alert('请输入提示词'); return; }

    // 隐藏之前的结果
    discardVideoResult();
    document.getElementById('id_video_status').style.display = 'none';
    document.getElementById('id_video_progress').classList.remove('is-visible');

    setVideoButtonLoading(true);
    setVideoStatus('⏳ 正在准备视频生成请求...', '');

    // 构建请求体
    var requestBody = {
        model: 'agnes-video-v2.0',
        prompt: prompt,
        num_frames: numFrames,
        frame_rate: 24
    };

    // 图生视频模式
    if (mode === 'img2vid') {
        var userImageUrl = document.getElementById('id_video_image_url').value.trim();

        // 如果用户提供了 URL，直接使用
        if (userImageUrl) {
            requestBody.image = userImageUrl;
            mLastVideoOriginalUrl = userImageUrl;
            setVideoStatus('⏳ 使用用户提供的图片 URL...', '');
        } else {
            // 没有提供 URL，尝试从当前画布捕获并上传
            setVideoStatus('⏳ 正在截取当前画布图像...', '');
            var imageDataUrl = captureCanvasDataUrl();
            if (!imageDataUrl) {
                setVideoStatus('❌ 截取图像失败', 'error');
                setVideoButtonLoading(false);
                return;
            }
            mLastVideoOriginalUrl = imageDataUrl;

            // 去掉 data URI 前缀，获取纯 base64 数据
            var rawBase64 = imageDataUrl;
            if (rawBase64.indexOf('base64,') > 0) {
                rawBase64 = rawBase64.substring(rawBase64.indexOf('base64,') + 7);
            }

            // 上传图片到图床获得公开可访问的 URL
            var uploadResult = uploadImageToUrl(rawBase64);
            // 等上传完成后才提交任务
            uploadResult.then(function (imageUrl) {
                // 上传成功后自动填入 URL 框，方便用户知道上传结果
                document.getElementById('id_video_image_url').value = imageUrl;
                requestBody.image = imageUrl;

                // 设置分辨率
                if (resolution === 'auto') {
                    var w = mPlaneTextureInfo ? mPlaneTextureInfo.width : 1152;
                    var h = mPlaneTextureInfo ? mPlaneTextureInfo.height : 768;
                    requestBody.width = w;
                    requestBody.height = h;
                } else {
                    setResolutionParams(requestBody, resolution);
                }

                submitVideoTask(apiKey, requestBody);
            }).catch(function (err) {
                setVideoStatus('❌ 图片上传失败: ' + err.message + '。请手动粘贴图片 URL 到上方输入框。', 'error');
                setVideoButtonLoading(false);
            });
            return; // 等上传完成后才提交任务
        }
    }

    // 设置分辨率参数（共用逻辑）
    if (mode === 'img2vid') {
        if (resolution === 'auto') {
            var w = mPlaneTextureInfo ? mPlaneTextureInfo.width : 1152;
            var h = mPlaneTextureInfo ? mPlaneTextureInfo.height : 768;
            requestBody.width = w;
            requestBody.height = h;
        } else {
            setResolutionParams(requestBody, resolution);
        }
        submitVideoTask(apiKey, requestBody);
        return;
    }

    // 文生视频模式：设置分辨率并提交任务
    if (mode === 'txt2vid') {
        if (resolution === 'auto') {
            requestBody.width = 1152;
            requestBody.height = 768;
        } else {
            setResolutionParams(requestBody, resolution);
        }
        submitVideoTask(apiKey, requestBody);
    }
}

/**
 * 提交视频生成任务到 API
 */
function submitVideoTask(apiKey, requestBody) {
    setVideoStatus('⏳ 正在提交视频生成任务...', '');
    setVideoProgress(0, '提交任务中...');

    fetch('https://apihub.agnes-ai.com/v1/videos', {
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + apiKey,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
    })
    .then(function (res) {
        if (!res.ok) {
            return res.json().then(function (err) { throw new Error(JSON.stringify(err)); });
        }
        return res.json();
    })
    .then(function (data) {
        var videoId = data.video_id || data.id;
        console.log('Video task created:', videoId, data);
        setVideoProgress(5, '✅ 任务已提交，排队中...');
        setVideoStatus('⏳ 视频生成中（排队中）...', '');

        // 开始轮询
        pollVideoResult(videoId, apiKey);
    })
    .catch(function (error) {
        console.error('Video task creation error:', error);
        setVideoStatus('❌ 创建任务失败: ' + error.message, 'error');
        setVideoButtonLoading(false);
    });
}

/**
 * 轮询视频生成结果
 */
var mPollRetryCount = 0; // 轮询重试计数（用于退避）

function pollVideoResult(videoId, apiKey) {
    if (mVideoPollingTimer) {
        clearTimeout(mVideoPollingTimer);
        mVideoPollingTimer = null;
    }

    fetch('https://apihub.agnes-ai.com/agnesapi?video_id=' + videoId, {
        method: 'GET',
        headers: {
            'Authorization': 'Bearer ' + apiKey
        }
    })
    .then(function (res) {
        if (res.status === 429) {
            // 限流：递增退避
            mPollRetryCount++;
            var backoff = Math.min(5000 * Math.pow(2, mPollRetryCount), 30000);
            console.warn('Rate limited, backing off ' + backoff + 'ms (attempt ' + mPollRetryCount + ')');
            setVideoStatus('⏳ API 限流，等待 ' + (backoff/1000) + ' 秒后重试...', '');
            mVideoPollingTimer = setTimeout(function () {
                pollVideoResult(videoId, apiKey);
            }, backoff);
            return; // 不继续处理
        }
        if (!res.ok) {
            throw new Error('Polling failed: ' + res.status);
        }
        mPollRetryCount = 0; // 成功后重置
        return res.json();
    })
    .then(function (data) {
        if (!data) return; // 429 情况已处理
        var status = data.status;
        var progress = data.progress || 0;

        if (status === 'queued') {
            setVideoProgress(10, '📋 排队中...');
            setVideoStatus('⏳ 视频生成任务排队中...', '');
            mVideoPollingTimer = setTimeout(function () {
                pollVideoResult(videoId, apiKey);
            }, 5000);
        } else if (status === 'in_progress') {
            var pct = Math.max(15, Math.min(90, progress));
            setVideoProgress(pct, '🎬 视频生成中 (' + pct + '%)');
            setVideoStatus('⏳ AI 正在生成视频...', '');
            mVideoPollingTimer = setTimeout(function () {
                pollVideoResult(videoId, apiKey);
            }, 5000);
        } else if (status === 'completed') {
            setVideoProgress(100, '✅ 视频生成完成!');
            setVideoStatus('✅ 生成完成！可点击「下载视频」或「应用到画布」', 'success');

            var videoUrl = data.remixed_from_video_id || data.video_url || data.url || '';
            var videoSize = data.size || '';

            if (videoUrl) {
                showVideoResult(videoUrl, videoSize);
            } else {
                setVideoStatus('❌ 未找到视频URL', 'error');
            }
            setVideoButtonLoading(false);
        } else if (status === 'failed') {
            var errMsg = data.error || '未知错误';
            if (typeof errMsg === 'object') errMsg = JSON.stringify(errMsg);
            setVideoStatus('❌ 视频生成失败: ' + errMsg, 'error');
            setVideoProgress(0, '❌ 生成失败');
            setVideoButtonLoading(false);
        } else {
            setVideoProgress(progress, '⏳ 状态: ' + status);
            mVideoPollingTimer = setTimeout(function () {
                pollVideoResult(videoId, apiKey);
            }, 5000);
        }
    })
    .catch(function (error) {
        console.error('Polling error:', error);
        // 429 已经在前面处理了，其他错误继续重试
        setVideoStatus('⏳ 网络错误，5秒后重试...', '');
        mVideoPollingTimer = setTimeout(function () {
            pollVideoResult(videoId, apiKey);
        }, 5000);
    });
}

/**
 * 显示视频结果
 */
function showVideoResult(videoUrl, videoSize) {
    mLastVideoResultUrl = videoUrl;

    var player = document.getElementById('id_video_player');
    player.src = videoUrl;

    var info = document.getElementById('id_video_info');
    info.textContent = videoSize ? '分辨率: ' + videoSize : '视频已就绪';

    // 显示结果面板
    document.getElementById('id_video_result').classList.add('is-visible');
}

/**
 * 下载视频文件
 */
function downloadVideoResult() {
    if (!mLastVideoResultUrl) return;
    var a = document.createElement('a');
    a.href = mLastVideoResultUrl;
    a.download = 'agnes-video-' + Date.now() + '.mp4';
    a.target = '_blank';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

/**
 * 将视频应用到画布（fitCenter 渲染播放）
 */
function applyVideoToCanvas() {
    if (!mLastVideoResultUrl) return;

    setVideoStatus('⏳ 正在加载视频到画布...', '');
    // 停止之前的视频播放
    stopVideoPlayback();

    // 先尝试直接加载（服务器可能支持 CORS）
    tryLoadVideoAsBlob(mLastVideoResultUrl)
        .then(function (blobUrl) {
            startCanvasPlayback(blobUrl);
        })
        .catch(function (err) {
            console.warn('Video blob load failed:', err);
            setVideoStatus('⚠️ 视频服务器不支持跨域播放，无法应用到画布。请使用「下载视频」按钮保存。', 'error');
            setVideoButtonLoading(false);
        });
}

/**
 * 尝试将远程视频通过 CORS 代理加载为 Blob，返回同源 blob URL
 * 顺序尝试多个代理服务
 */
function tryLoadVideoAsBlob(videoUrl) {
    var proxies = [
        'https://corsproxy.io/?url=',
        'https://api.allorigins.win/raw?url=',
    ];

    // 先尝试直接 fetch（如果服务器支持 CORS 则无需代理）
    function tryDirect() {
        return fetch(videoUrl, { mode: 'cors' })
            .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.blob();
            })
            .then(function (blob) { return URL.createObjectURL(blob); });
    }

    function tryProxy(index) {
        if (index >= proxies.length) return Promise.reject(new Error('所有代理均失败'));
        var proxyUrl = proxies[index] + encodeURIComponent(videoUrl);
        return fetch(proxyUrl)
            .then(function (r) {
                if (!r.ok) throw new Error('Proxy HTTP ' + r.status);
                return r.blob();
            })
            .then(function (blob) { return URL.createObjectURL(blob); })
            .catch(function () { return tryProxy(index + 1); });
    }

    return tryDirect()
        .catch(function () {
            console.log('Direct CORS fetch failed, trying proxy...');
            return tryProxy(0);
        });
}

/**
 * 使用视频 blob URL 开始画布播放
 */
function startCanvasPlayback(blobUrl) {
    // 创建 video 元素
    var video = document.createElement('video');
    video.src = blobUrl;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.autoplay = true;

    // 创建 WebGL 纹理
    var texture = mGl.createTexture();
    mGl.bindTexture(mGl.TEXTURE_2D, texture);
    var level = 0;
    var internalFormat = mGl.RGBA;
    var width = 1;
    var height = 1;
    var border = 0;
    var srcFormat = mGl.RGBA;
    var srcType = mGl.UNSIGNED_BYTE;
    var pixel = new Uint8Array([0, 0, 0, 255]);
    mGl.texImage2D(mGl.TEXTURE_2D, level, internalFormat, width, height, border, srcFormat, srcType, pixel);
    mGl.texParameteri(mGl.TEXTURE_2D, mGl.TEXTURE_WRAP_S, mGl.CLAMP_TO_EDGE);
    mGl.texParameteri(mGl.TEXTURE_2D, mGl.TEXTURE_WRAP_T, mGl.CLAMP_TO_EDGE);
    mGl.texParameteri(mGl.TEXTURE_2D, mGl.TEXTURE_MIN_FILTER, mGl.LINEAR);
    mGl.texParameteri(mGl.TEXTURE_2D, mGl.TEXTURE_MAG_FILTER, mGl.LINEAR);

    mVideoElement = video;
    mVideoTexture = texture;

    // 初始化纹理信息（尺寸在加载后更新）
    mPlaneTextureInfo = {
        texture: texture,
        width: 640,
        height: 480,
        aspectRatio: 640 / 480
    };

    // 等待视频元数据加载完成
    video.addEventListener('loadedmetadata', function () {
        mPlaneTextureInfo.width = video.videoWidth;
        mPlaneTextureInfo.height = video.videoHeight;
        mPlaneTextureInfo.aspectRatio = video.videoWidth / video.videoHeight;
        console.log('Video loaded:', video.videoWidth, 'x', video.videoHeight);
    });

    video.addEventListener('canplay', function () {
        video.play().catch(function (e) { console.warn('Video play failed:', e); });
        mIsVideoPlaying = true;
    });

    // 重置所有变换
    mScale = 1.0;
    mTransX = 0;
    mTransY = 0;
    mPitching = 0;
    mYawing = 0;
    mRolling = 0;
    mMirrorX = 1.0;
    mMirrorY = 1.0;
    resetCropStateForNewTexture();

    // 确保渲染循环在运行
    if (!mContinuous) {
        mContinuous = true;
        requestAnimationFrame(render);
    }

    // 隐藏结果面板
    discardVideoResult();

    setVideoStatus('✅ 视频已应用到画布（fitCenter 模式播放）', 'success');
    setTimeout(function () {
        var el = document.getElementById('id_video_status');
        if (el) el.style.display = 'none';
    }, 3000);
}

/**
 * 停止视频播放（恢复为静态纹理）
 */
function stopVideoPlayback() {
    mIsVideoPlaying = false;

    if (mVideoElement) {
        mVideoElement.pause();
        mVideoElement.src = '';
        mVideoElement.load();
        mVideoElement = null;
    }

    if (mVideoTexture) {
        mGl.deleteTexture(mVideoTexture);
        mVideoTexture = null;
    }
}

/**
 * 放弃视频结果
 */
function discardVideoResult() {
    document.getElementById('id_video_result').classList.remove('is-visible');

    var player = document.getElementById('id_video_player');
    player.pause();
    player.src = '';

    if (mVideoPollingTimer) {
        clearTimeout(mVideoPollingTimer);
        mVideoPollingTimer = null;
    }

    setVideoButtonLoading(false);
}
