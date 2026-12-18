'use client';

import { ConfigProvider } from 'antd';
import type { ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import type { ReactNode } from 'react';

const theme: ThemeConfig = {
  token: {
    colorPrimary: '#0284c7',
    colorInfo: '#0284c7',
    colorInfoBg: '#e0f7fa',
    colorInfoBorder: '#a5f3fc',
    colorInfoText: '#0e7490',
    colorText: '#0f172a',
    colorTextSecondary: '#4b617a',
    colorBorder: '#cbdceb',
    colorBorderSecondary: '#dfecf7',
    colorBgLayout: '#f3f8fd',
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
    Table: { headerBg: '#f5fbff', headerColor: '#4b617a', borderColor: '#dfecf7', rowHoverBg: '#ecfeff' },
    Tabs: { inkBarColor: '#0284c7', itemSelectedColor: '#0284c7', itemHoverColor: '#0369a1' },
    Tag: { borderRadiusSM: 6 },
  },
};

/** 为工具箱的 Ant Design 组件提供主题和中文文案。 */
export function UiTheme({ children }: { children: ReactNode }) {
  return <ConfigProvider locale={zhCN} theme={theme}>{children}</ConfigProvider>;
}
