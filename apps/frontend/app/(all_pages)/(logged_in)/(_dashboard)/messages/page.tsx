import { MOCK_THREADS, MOCK_MESSAGES } from '@/app/lib/mock-data';
import MessagesClient from '@/app/components/messages/messages-client';

export default function MessagesPage() {
  return <MessagesClient initialThreads={MOCK_THREADS} initialMessages={MOCK_MESSAGES} />;
}
