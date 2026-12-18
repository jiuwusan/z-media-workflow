'use client';

import { ConfigProvider } from 'antd';
import type { ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import type { ReactNode } from 'react';

const theme: ThemeConfig = {
  token: {
    colorPrimary: '#0284c7',
    colorInfo: '#0284c7',
    colorText: '#0f172a',
    colorTextSecondary: '#475569',
    colorBorder: '#cbd5e1',
    colorBorderSecondary: '#e2e8f0',
    colorBgLayout: '#f4f7fb',
    borderRadius: 8,
    borderRadiusLG: 14,
    controlHeight: 38,
    controlHeightLG: 44,
    fontFamily: 'inherit',
  },
  components: {
    Button: { primaryShadow: 'none', defaultShadow: 'none', fontWeight: 550 },
    Card: { headerFontSize: 16, borderRadiusLG: 16 },
    Form: { labelFontSize: 14, itemMarginBottom: 20 },
    Modal: { titleFontSize: 18 },
    Table: { headerBg: '#f8fafc', headerColor: '#475569', borderColor: '#e2e8f0', rowHoverBg: '#f0f9ff' },
    Tabs: { inkBarColor: '#0284c7', itemSelectedColor: '#0284c7', itemHoverColor: '#0369a1' },
    Tag: { borderRadiusSM: 6 },
  },
};

/** 为工具箱的 Ant Design 组件提供主题和中文文案。 */
export function UiTheme({ children }: { children: ReactNode }) {
  return <ConfigProvider locale={zhCN} theme={theme}>{children}</ConfigProvider>;
}
