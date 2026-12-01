import './globals.css';

export const metadata = {
  title: 'Paraclete Support Desk',
  description: 'Multi-inbox support ticketing, AI copilot, and tamper-evident security audit portal.',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
