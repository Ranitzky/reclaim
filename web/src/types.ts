export interface Settings {
  language: "" | "de" | "en";
  zone: string;
  firstDays: number;
  repeatDays: number;
  hour: string;
}

export interface Bootstrap {
  setup: boolean;
  authorized: boolean;
  mode: string;
  settings: Settings;
  today: string;
  currencies: Record<string, number>;
}

export interface Payment {
  id: string;
  amount: number;
  date: string;
}

export interface Attachment {
  id: string;
  name: string;
  type: string;
}

export interface Parcel {
  id: string;
  revision: string;
  description: string;
  merchant: string;
  orderNumber: string;
  carrier: string;
  tracking: string;
  trackingURL: string;
  notes: string;
  shipped: string;
  currency: string;
  expected: number | null;
  firstDays: number | null;
  state: "open" | "waived" | "refunded";
  closedAt?: string;
  closeNote?: string;
  unspecifiedFinal?: boolean;
  paused: boolean;
  remindOn?: string;
  payments: Payment[];
  attachments: Attachment[];
  received: number;
  outstanding: number | null;
  trackLink: string;
  due: string;
  next: string | null;
  overdue: boolean;
}

export interface Channel {
  details: boolean;
  error?: string;
}

export interface Token {
  id: string;
  label: string;
}

export interface ImportResult {
  version: string;
  new: number;
  identical: number;
  imported: number;
  conflicts: {local: Parcel; incoming: Parcel}[];
}
