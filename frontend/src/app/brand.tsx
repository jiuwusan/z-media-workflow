'use client';

import Image from 'next/image';
import Link from 'next/link';
import { withBasePath } from './base-path';

/** 展示品牌标识，并链接到首页。 */
export function Brand() {
  return (
    <Link className="brand" href="/">
      <span className="brand-mark" aria-hidden="true">
        <Image src={withBasePath('/icon.svg')} width={32} height={32} alt="" unoptimized />
      </span>
      Z Media Workflow
    </Link>
  );
}
