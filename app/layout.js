import { Geist, Geist_Mono } from 'next/font/google';
import { CopilotProvider } from '@/components/CopilotContext.jsx';
import './globals.css';

const sans = Geist({ subsets: ['latin'], variable: '--font-sans', display: 'swap' });
const mono = Geist_Mono({ subsets: ['latin'], variable: '--font-mono', display: 'swap' });

export const metadata = {
  title: {
    default: 'Support Desk · Paraclete',
    template: '%s · Paraclete Support Desk',
  },
  description: 'Multi-inbox support ticketing, AI copilot, and tamper-evident security audit portal.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <CopilotProvider>{children}</CopilotProvider>
      </body>
    </html>
  );
}
