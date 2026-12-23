'use client';

import { MobileOutlined } from '@ant-design/icons';
import { Button, Modal } from 'antd';
import Image from 'next/image';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { withBasePath } from './base-path';
import styles from './workspace-shell.module.css';

type InstallOutcome = { outcome: 'accepted' | 'dismissed' };
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<InstallOutcome>;
};

/** 判断当前是否已从主屏幕以独立应用模式启动。 */
function isStandaloneMode(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return window.matchMedia('(display-mode: standalone)').matches || Boolean(nav.standalone);
}

/** 订阅主屏幕独立模式状态变化，避免同步 effect 写入状态。 */
function subscribeStandalone(callback: () => void): () => void {
  const media = window.matchMedia('(display-mode: standalone)');
  media.addEventListener('change', callback);
  window.addEventListener('appinstalled', callback);
  return () => {
    media.removeEventListener('change', callback);
    window.removeEventListener('appinstalled', callback);
  };
}

/** 识别 iOS / iPadOS 设备，用于在指引弹窗中优先展示对应操作步骤。 */
function detectIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/** 在移动端抽屉菜单内提供轻量「添加到主屏幕」引导，已安装独立运行时自动隐藏。 */
export function InstallAppButton({ onTrigger }: { onTrigger?: () => void }) {
  const standalone = useSyncExternalStore(subscribeStandalone, isStandaloneMode, () => true);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    /** 捕获 Chromium 系浏览器的原生安装事件，仅在用户主动点击时触发。 */
    function handleBeforeInstall(event: Event) {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    }

    /** 安装完成后立即隐藏引导入口。 */
    function handleInstalled() {
      setInstalled(true);
      setDeferredPrompt(null);
      setGuideOpen(false);
    }

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleInstalled);
    };
  }, []);

  if (standalone || installed) return null;

  /** 支持原生安装弹窗时直接唤起，否则打开分平台图文指引弹窗。 */
  async function handleClick() {
    if (deferredPrompt) {
      setInstalling(true);
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          setInstalled(true);
          onTrigger?.();
        }
        setDeferredPrompt(null);
      } finally {
        setInstalling(false);
      }
      return;
    }
    setGuideOpen(true);
  }

  const isIos = detectIosDevice();

  return (
    <>
      <div className={styles.installSection}>
        <Button
          block
          icon={<MobileOutlined aria-hidden="true" />}
          loading={installing}
          onClick={() => void handleClick()}
        >
          添加到主屏幕
        </Button>
      </div>
      <Modal
        open={guideOpen}
        title="添加到主屏幕"
        footer={<Button type="primary" onClick={() => setGuideOpen(false)}>知道了</Button>}
        onCancel={() => setGuideOpen(false)}
        width={400}
      >
        <div className={styles.installGuide}>
          <div className={styles.installGuideHeader}>
            <Image src={withBasePath('/icon.svg')} width={48} height={48} alt="" aria-hidden="true" unoptimized className={styles.installGuideIcon} />
            <div>
              <strong>Z Media Workflow</strong>
              <p>添加到手机主屏幕后，可像原生应用一样全屏快速打开。</p>
            </div>
          </div>
          {isIos ? (
            <ol className={styles.installSteps}>
              <li>点击 Safari 底部工具栏的<strong>「分享」</strong>图标。</li>
              <li>在弹出菜单中向下滑动，选择<strong>「添加到主屏幕」</strong>。</li>
              <li>确认名称为 <strong>Z Media</strong> 后，点击右上角<strong>「添加」</strong>即可。</li>
            </ol>
          ) : (
            <ol className={styles.installSteps}>
              <li><strong>Android（Chrome / Edge）</strong>：点击浏览器右上角菜单<strong>「⋮」</strong>，选择<strong>「添加到主屏幕」</strong>或<strong>「安装应用」</strong>并确认。</li>
              <li><strong>iOS（Safari）</strong>：点击底部<strong>「分享」</strong>图标，选择<strong>「添加到主屏幕」</strong>后点击右上角<strong>「添加」</strong>。</li>
            </ol>
          )}
        </div>
      </Modal>
    </>
  );
}
