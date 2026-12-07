/**
 * The shape every card-statement parser produces.
 *
 * A parser reads the text of one issuer's statement (`pdftotext -layout`
 * output) and returns the lines as printed, with the statement's own totals so
 * the parse can be checked against them (`checkTotals`). It never looks at the
 * ledger: matching, suggestions and writing are `statement-import.ts`.
 *
 * Amounts follow the statement's convention, not the ledger's: positive is a
 * charge (the card owes more), negative a credit (payment, refund, cashback).
 */
import type * as D from '../decimal.js';

export type LineKind =
  /** An ordinary purchase. */
  | 'purchase'
  /** A refund or reversal of a purchase. */
  | 'refund'
  /** A payment into the card (autopay, transfer). Matches a transfer from a bank; never written. */
  | 'payment'
  /** Foreign-transaction fee / service fee on a foreign purchase. */
  | 'fx-fee'
  /** Annual fee, late fee, cash-advance fee, interest and similar charges. */
  | 'fee'
  /** A fee waiver, an adjustment, a rounding correction. */
  | 'adjustment'
  /** Cashback or a reward credited to the card. Zero-amount lines are rewards paid elsewhere. */
  | 'cashback'
  /** One period of an instalment plan. The ledger records the whole purchase once. */
  | 'instalment'
  /** "消費轉分期": the credit that turns a purchase into a plan (paired with that purchase). */
  | 'conversion';

export interface InstalmentInfo {
  /** This line is period `period` of `of` (either may be unknown). */
  period: number | null;
  of: number | null;
  /** Principal still to be billed after this period, when printed. */
  outstanding: D.Dec | null;
  /** The plan's original amount, when printed or derivable (period 1: this + outstanding). */
  original: D.Dec | null;
}

export interface StatementLine {
  /** Position in the statement, from 0; stable across re-parses of the same text. */
  index: number;
  /** The card the line belongs to, when the statement prints it. */
  cardLast4: string | null;
  /** Transaction date (消費日), or the posting date when that is all there is. ISO. */
  date: string;
  /** Posting date (入帳日 / 入帳起息日), ISO, when printed. */
  postDate: string | null;
  description: string;
  /** Positive = charge, negative = credit. In the statement's currency. */
  amount: D.Dec;
  kind: LineKind;
  /** Foreign-currency purchases: the original amount as printed. */
  foreign: { currency: string; amount: string } | null;
  instalment: InstalmentInfo | null;
}

export interface StatementCard {
  last4: string;
  /** The card's name as printed, when there is one. */
  label: string | null;
  /** The per-card subtotal the statement prints, when it does (checked against the lines). */
  subtotal: D.Dec | null;
}

export interface ParsedStatement {
  /** Registry id of the parser ('ctbc', 'taishin', ...). */
  issuer: string;
  /** Display name (中國信託), a translation key: show it with t(). */
  issuerName: string;
  currency: string;
  /** 結帳日, ISO. */
  closingDate: string;
  /** 繳款截止日, ISO, when printed. */
  dueDate: string | null;
  /** First day the statement covers: the day after the previous closing date when printed, else derived. */
  periodStart: string;
  /** 上期應繳總額. */
  previousBalance: D.Dec | null;
  /** 本期應繳總額: positive = owed. */
  closingBalance: D.Dec;
  /** 本期最低應繳金額. */
  minimumDue: D.Dec | null;
  /**
   * Instalment principal not yet billed (未到期分期本金), when printed. The
   * ledger records an instalment purchase whole, so the card's ledger balance
   * at the closing date is -(closingBalance + instalmentOutstanding).
   */
  instalmentOutstanding: D.Dec | null;
  cards: StatementCard[];
  lines: StatementLine[];
  /** Things the parser noticed but could not resolve; shown with the result. */
  warnings: string[];
}

export interface StatementParser {
  id: string;
  /** The issuer's name, a translation key (N_): show it with t(). */
  name: string;
  /**
   * The layout was built from synthetic statements only, never checked against
   * a real one: the issuer lists say so, and nothing should be imported from it
   * into a real ledger until it has been.
   */
  unverified?: boolean;
  /**
   * Card accounts must be confirmed: one counts only when the request names it
   * (套用對應, or a mapping remembered by a confirmed import), never the upload
   * link's or a guess. Lines are added only for confirmed cards, and the
   * autopay changes on 套用對應 alone, naming every card's account.
   */
  autopayOnConfirm?: boolean;
  /** True when the text is this issuer's statement. Cheap: it runs for every parser. */
  detect(text: string): boolean;
  parse(text: string): ParsedStatement;
}
