import { getLocale, t } from './i18n';
import type { AgentToolCapability } from '../agent-details-types';

// These identifiers describe built-in tools, not user-authored files or instructions.
const english: Record<string, { label: string; description: string }> = {
  google_request_authorization: { label: 'Request Google access', description: 'Ask for the Google permissions needed for your task in your private chat.' },
  google_mail_search: { label: 'Search Gmail', description: 'Search your authorized Gmail mailbox and find messages to read.' },
  google_mail_read: { label: 'Read Gmail', description: 'Read an authorized email, including its text and attachment information.' },
  google_mail_attachment: { label: 'Read email attachments', description: 'Read attachments from an authorized Gmail message.' },
  google_calendar_events: { label: 'Read Google Calendar', description: 'List events from your authorized Google Calendar.' },
  google_calendar_freebusy: { label: 'Check calendar availability', description: 'Check free and busy times without changing your calendar.' },
  google_action_status: { label: 'Check Google action status', description: 'Check a proposed Google action. This tool cannot approve or execute it.' },
  google_mail_prepare: { label: 'Prepare email for approval', description: 'Prepare an email for your review. It is sent only after you approve it in the app.' },
  google_calendar_prepare: { label: 'Prepare event for approval', description: 'Prepare a new or updated calendar event. Changes are made only after you approve them in the app.' },
  parse_document: { label: 'Parse documents', description: 'Process PDF, Word, Excel, and PowerPoint attachments in the background. Scanned PDFs can use text recognition.' },
  read_document: { label: 'Read documents', description: 'Read processed document text with references to the original pages or elements.' },
  search_document: { label: 'Search documents', description: 'Find keywords in authorized documents and return matching excerpts with source references.' },
  read_spreadsheet: { label: 'Read Excel cells', description: 'Read saved cell values, formulas, and cached results by sheet and range. Up to 200 cells per request; formulas are not recalculated.' },
};

export function toolCopy(capability: AgentToolCapability, field: 'label' | 'description'): string {
  return getLocale() === 'en' && Object.hasOwn(english, capability.name) ? english[capability.name][field] : t(capability[field]);
}
