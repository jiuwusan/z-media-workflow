import type { ReactNode } from 'react';
import { Brand } from './brand';

export function AuthLayout({ title, description, children }: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <main className="auth-layout">
      <div className="auth-card">
        <div className="auth-art" aria-hidden="true" />
        <div className="auth-content">
          <Brand />
          <header className="auth-heading">
            <h1>{title}</h1>
            <p>{description}</p>
          </header>
          {children}
        </div>
      </div>
    </main>
  );
}
