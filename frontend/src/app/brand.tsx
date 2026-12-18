'use client';

import { AppstoreOutlined } from '@ant-design/icons';
import Link from 'next/link';

/** 展示品牌标识，并链接到首页。 */
export function Brand() {
  return (
    <Link className="brand" href="/">
      <span className="brand-mark" aria-hidden="true"><AppstoreOutlined /></span>
      Z Media Workflow
    </Link>
  );
}
