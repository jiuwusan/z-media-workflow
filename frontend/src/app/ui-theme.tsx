'use client';

import { ConfigProvider, type ThemeConfig } from 'antd';
import type { ReactNode } from 'react';

const theme: ThemeConfig = {
  token: {
    colorPrimary: '#6547d8',
    colorLink: '#593cca',
    colorText: '#231e35',
    colorTextSecondary: '#655e77',
    colorBorder: '#ded9e9',
    colorBgContainer: '#ffffff',
    colorError: '#b52d54',
    borderRadius: 9,
    controlHeight: 40,
    fontFamily: 'var(--ui-font)',
  },
  components: {
    Button: { primaryShadow: 'none', fontWeight: 600 },
    Form: { itemMarginBottom: 20, labelColor: '#342b46' },
    Modal: { titleFontSize: 18, paddingContentHorizontalLG: 24 },
  },
};

export function UiTheme({ children }: { children: ReactNode }) {
  return <ConfigProvider theme={theme}>{children}</ConfigProvider>;
}
