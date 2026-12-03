var glConfig = {
    instance : null,
    clearColor : vec4.fromValues(0.9, 0.9, 0.9, 1.0)
};

let instance = null;

function initialize(glInstance) {
    glConfig.clearColor = vec4.fromValues(0.9, 0.9, 0.9, 1.0);
    glConfig.instance   = glInstance;
}

class GLCanvas {
    constructor(glView) {
        instance = this;
        let gl = null;
        try {
            // stencil:true —— 申请模板缓冲，供「模板测试」demo 做遮罩描边。
            // WebGL 默认不分配 stencil buffer，不加这个标志 gl.enable(gl.STENCIL_TEST) 会无效。
            gl = glView.getContext('webgl', {antialias:true, stencil:true});
            // getContext 在失败时返回 null（不抛异常），例如 GPU 进程刚复位、
            // 浏览器暂时拒绝创建上下文时。此时必须判空，否则后续 gl.xxx 会崩。
            if (!gl) {
                console.error("WebGL context creation returned null (GPU 复位或浏览器不支持)。请重启浏览器后重试。");
                this.mGL        = null;
                this.mGLView    = glView;
                this.mIsGLValid = false;
                return;
            }
            glView.glCanvas = this;

            this.mGL              = gl;
            this.mGLView          = glView;
            this.mIsGLValid       = true;
            this.mRenderTime      = new Date().getTime();
            this.mRenderPending   = false;
            console.log('[GLCanvas] create GLCanvas instance');
        } catch (exp) {
            console.error("WebGL isn't support!");
            this.mIsGLValid = false;
        }
    }
  
    create() {
        console.log('[onGLCreated]');
        // GL 上下文无效（如 GPU 复位后创建失败）时不继续初始化，避免 null 崩溃。
        if (!this.mIsGLValid || !this.mGL) {
            console.error('[GLCanvas] GL 无效，跳过初始化。请重启浏览器后重试。');
            return;
        }
        this.onGLCreated();
        this.mIsGLValid = true;
        initialize(this);
        this.loadResources();
    }
  
    loadResources() {
        console.log('[onResourceLoading]');
        if (!this.mIsGLValid) 
            return;
        this.onGLResourcesLoading();
    }
  
    resize(width, height) {
        console.log('[onGLResize] size = (' + width + ', ' + height + '), ratio = ' + (width / height));
    
        if (!this.mIsGLValid) 
            return;
        this.mGL.viewport(0, 0, width, height);
        this.mGL.viewportWidth  = width;
        this.mGL.viewportHeight = height;
        this.mGLView.width      = width;
        this.mGLView.height     = height;
        if (this.mGLView.style != null && this.mGLView.style != 'undefined') {
            this.mGLView.style.width    = width;
            this.mGLView.style.height   = height;
        } else {
            this.mGLView.style          = {};
            this.mGLView.style.width    = width;
            this.mGLView.style.height   = height;
        }
        this.requestRender();
        this.onGLResize(width, height);
    }
  
    destory() {
        console.log('[onGLDestoryed]');
        this.onGLDestoryed();
    }
  
    // 暂停 / 恢复主画布渲染。
    // 嵌入型 demo（空战 WebGPU 版、NeRF、GaussianSplat 等）用 iframe 盖住主画布时，
    // 主画布虽然被 display:none 隐藏，渲染循环仍在跑 —— 每帧白烧一份全屏 WebGL，
    // 和 iframe 里的 WebGPU 抢 GPU（实测主画布仍在跑 19 fps，空战被压到 33 fps）。
    setSuspended(suspended) {
        if (!instance)
            return;
        suspended = !!suspended;
        if (instance.mSuspended === suspended)
            return;
        instance.mSuspended = suspended;
        if (!suspended) instance.requestRender();
    }

    requestRender() {
        if (!instance.mIsGLValid)
            return;
        if (instance.mSuspended)
            return;
        // 防止多个 requestAnimationFrame 回调同时排队 —— 否则在每帧都调用
        // requestRender 的连续渲染（如惯性、拖动）场景下回调会指数级堆积，导致卡顿。
        if (instance.mRenderPending)
            return;
        instance.mRenderPending = true;
        requestAnimationFrame(function () {
            instance.mRenderPending = false;
            let time      = new Date().getTime();
            let deltaTime = time - instance.mRenderTime;
            deltaTime *= 0.001; // convert to seconds
            instance.mRenderTime = time;
            instance.onDrawFrame.call(instance, time, deltaTime);
        });
    }
  
    getGL() {
        return this.mGL;
    }
  
    glCreated() {
        console.log('[onGLCreated]');
        this.onGLCreated();
    }
  
    onDrawFrame(time, deltaTime) {
        if (!this.mIsGLValid) 
            return;
        if (this.mGL == null) {
            console.log('[onDrawFrame] GL is null, cancel render');
            return;
        }
    
        let gl = this.mGL;
        gl.clearColor(
            glConfig.clearColor[0],
            glConfig.clearColor[1],
            glConfig.clearColor[2],
            glConfig.clearColor[3]
        );
        gl.clear(gl.COLOR_BUFFER_BIT);
        console.log('[onDrawFrame] time = ' + time + ', delta = ' + deltaTime);
        this.onDrawFrame(time, deltaTime);
    }
  
    onGLCreated() {}
    onGLResourcesLoading() {}
    onGLResize(width, height) {}
    onDrawFrame(time, deltaTime) {}
    onGLDestoryed() {}
}