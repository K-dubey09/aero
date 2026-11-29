/**
 * @module nlp/lang
 * Language detection for the AERO Lite NLP engine: Devanagari script or a
 * wide Hinglish marker list → 'hinglish', otherwise 'en'. Pure and cheap —
 * called on every chat turn.
 */

import type { NlpLang } from './types'

const HINGLISH_MARKERS =
  /\b(hai|hain|hoga|hogi|honge|kya|kyu|kyon|kaise|kaisa|kaisi|kitna|kitne|kitni|mera|meri|mere|apna|apni|bachche|bacche|baccha|bhai|yaar|acha|achha|accha|thik|theek|nahi|haan|haanji|matlab|chahiye|sakta|sakte|sakti|karo|karna|kar|karta|karti|karenge|abhi|ghar|gharwale|bahar|baahar|andar|batao|bata|batao|dedo|dena|dijiye|jaldi|raat|subah|shaam|din|kal|aaj|aajkal|hawa|saans|dama|damma|sehat|tabiyat|bimari|bimar|khatra|paudha|paudhe|pata|zara|wala|wali|hum|tum|aap|bhi|par|liye|gya|jata|raha|rahi|rahe|shehar|shahar|city|upar|neeche|band|chalu|shuru|khatam|bar|barsat|garmi|sardi|kaun|konsa|kab|kahan|idhar|udhar|yahan|wahan|bahut|thoda|zyada|kam|accha|bura|kharab)\b/i

export function detectLanguage(text: string): NlpLang {
  if (!text) return 'en'
  if (/[\u0900-\u097F]/.test(text)) return 'hinglish'
  return HINGLISH_MARKERS.test(text) ? 'hinglish' : 'en'
}
