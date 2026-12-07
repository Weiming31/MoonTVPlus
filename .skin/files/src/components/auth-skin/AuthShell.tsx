/* eslint-disable @typescript-eslint/no-explicit-any */
'use client';

import { ReactNode, useEffect, useRef } from 'react';
import { useTheme } from 'next-themes';

import './auth-skin.css';

/**
 * 登录 / 注册页的"外壳"。
 *
 * 只负责两件事：
 *   1. 铺背景层（LQIP 纯色 → 静态海报，海报加载完淡入）
 *   2. 提供 .auth-stage 这个居中的定位上下文，供 .auth-card / .auth-toolbar 用
 *
 * 不含任何业务逻辑，也不碰任何表单状态 —— 换掉这个组件，页面的登录注册功能
 * 完全不受影响。这里**不再播放视频**：登录页只是一层皮，静态海报足够，
 * 也省掉 1MB 级的 mp4 体积与首屏带宽。
 */

const TIER_BREAKPOINT = 860;

// 资源路径全部相对 public/。要换图，直接覆盖 public/icons/skin/ 下的同名文件。
const ASSET = {
  poster: {
    1440: '/icons/skin/login-bg-poster-1440.webp',
    640: '/icons/skin/login-bg-poster-640.webp',
  },
} as const;

type Tier = keyof typeof ASSET.poster;

function currentTier(): Tier {
  return window.matchMedia(`(max-width: ${TIER_BREAKPOINT}px)`).matches ? 640 : 1440;
}

export function AuthShell({
  children,
  image,
}: {
  children: ReactNode;
  /**
   * 后台配置的静态背景图（LOGIN_BACKGROUND_IMAGE / REGISTER_BACKGROUND_IMAGE）。
   * 给了它就用它，官方的这张图配置因此不会失效。
   */
  image?: string;
}) {
  const bgRef = useRef<HTMLDivElement>(null);
  const { setTheme } = useTheme();

  /**
   * 登录 / 注册页的品牌基调是暗色。
   * 这里只做「兜底」：用户没显式选过主题（localStorage 里是空或 'system'）时落 dark；
   * 一旦他自己点过右上角开关，就尊重他的选择，不再插手 —— 否则等于把开关废掉。
   */
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('theme');
      if (!saved || saved === 'system') setTheme('dark');
    } catch {
      /* 无痕模式禁 localStorage：忽略即可，不阻断渲染 */
    }
  }, [setTheme]);

  useEffect(() => {
    const box = bgRef.current;
    if (!box) return;

    const poster = box.querySelector<HTMLElement>('.auth-poster');
    if (!poster) return;

    let disposed = false;
    const showPoster = () => {
      if (!disposed) poster.classList.add('ready');
    };

    const posterSrc = (t: Tier) => image || ASSET.poster[t];

    let img: HTMLImageElement;
    const load = (t: Tier) => {
      poster.style.backgroundImage = `url("${posterSrc(t)}")`;
      const next = new Image();
      next.onload = () => {
        if (next.decode) next.decode().then(showPoster, showPoster);
        else showPoster();
      };
      next.onerror = showPoster;
      next.src = posterSrc(t);
      return next;
    };

    let tier = currentTier();
    img = load(tier);
    // 兜底：图迟迟不动（弱网 / webp 不支持）也只让 LQIP 继续垫着
    const timer = window.setTimeout(showPoster, 3000);

    // 视口跨断点时换档（手机横竖屏切换）
    let resizeTimer = 0;
    const onResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const next = currentTier();
        if (next === tier) return;
        tier = next;
        img.onload = null;
        img.onerror = null;
        img = load(tier);
      }, 700);
    };
    window.addEventListener('resize', onResize);

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
      img.onload = null;
      img.onerror = null;
    };
  }, [image]);

  return (
    <div className='auth-stage'>
      <div className='auth-bg' ref={bgRef} aria-hidden='true'>
        <div className='auth-lqip' />
        <div className='auth-poster' />
      </div>
      {children}
    </div>
  );
}