'use client';

import dynamic from 'next/dynamic';

// Reads the share code out of the address, so it renders in the browser only.
const SharedView = dynamic(() => import('../../components/SharedView.tsx'), {
  ssr: false,
  loading: () => <p className="loading">Opening the shared table…</p>,
});

export default function SharedPage() {
  return <SharedView />;
}
