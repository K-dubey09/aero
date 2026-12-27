# Conversion & trust — design to sell, per business field

A redesign that only looks good is decoration. The page's job is to move a visitor to
one clear action. Ground rules researched from current CRO guidance: one primary goal
per page, reduce clutter, place social proof next to decision points (testimonials,
trust badges, reviews), and make the next step obvious without dark patterns.

## 1. The trust ladder (order matters — a visitor reads top-down)

1. **Immediate clarity** (hero): what it is, who it's for, the one action. No jargon.
2. **Risk reversal** near the primary CTA: free tier / refund / "no card required" /
   "drafting help, not legal advice" — whatever the business honestly offers.
3. **Proof by numbers**: verifiable stats (counts, turnaround, verified dates) — the
   SAME numbers as everywhere else on the page (integrity rule 6).
4. **Testimonials / reviews**: 2–4 named quotes with role + date. If the user did not
   supply them, label them **"sample testimonial — replace before launch"** visibly in
   the UI and in the README. Never invent a real-sounding person without the label.
5. **Credentials row**: certifications, memberships, press mentions, partner logos the
   business actually has (or clearly-labeled placeholders).
6. **Process transparency**: 3-step "how it works" removes fear of the unknown.
7. **Objection handling**: FAQ answers written from the customer's side (price, time,
   risk, effort, what happens after paying).

## 2. Industry module menu — add the ones the field expects

Ask "what does a *credible* site in this field always show?" and add missing modules
(marked sample where invented):

- **Professional services** (legal, tax, consulting): credentials & bar/association
  memberships, fee transparency table, confidentiality statement, consult CTA, statute/
  regulation citations, "we are not X" disclaimers.
- **Healthcare**: provider licenses, insurance/payment info, privacy (HIPAA-style)
  statement, appointment CTA, emergency-contact guidance.
- **SaaS / digital product**: interactive demo or screenshot, pricing tiers with a
  highlighted "most popular", feature comparison, changelog/docs link, uptime/security
  statement, free-trial CTA.
- **E-commerce / local business**: shipping & returns, payment-trust badges, reviews
  with star distribution, map/hours/phone, stock/delivery estimate.
- **Education / courses**: instructor credentials, syllabus outline, outcome stats,
  student reviews, enrollment deadline.

## 3. CTA hierarchy and placement

One primary action (filled button, repeated at hero, mid-page after proof, and near the
end); one secondary (outline); no third competing action. Primary CTA copy = outcome,
not mechanism ("Draft my document", not "Submit form"). Sticky nav keeps the CTA one
tap away on mobile; forms ask for the minimum (name + one contact field) and say what
happens next.

## 4. Field research step (do this BEFORE designing)

When the business field is known, run web research (z-ai `web_search`) and record
findings in notes.md:
1. `<field> landing page best practices 2025/2026` — patterns buyers of that field see.
2. `<field> website trust signals examples` — the modules customers expect.
3. 1–2 competitor sites for the field's visual conventions (colors that read credible:
   e.g. legal/finance → deep green/navy + serif; health → clean blue/white; kids → warm
   bright). Conventions exist because they lower perceived risk — break them only
   deliberately.
4. Fold conclusions into the design brief: palette rationale, module list, CTA choice,
   and the keyword list feeding titles/descriptions (see seo-and-performance.md §5).

## 5. Dark patterns — never

Fake countdown timers, hidden fees revealed at checkout, pre-checked add-ons, fake
urgency ("only 2 left" without data), unsubscribe traps, and confirm-shaming ("No
thanks, I hate saving money"). They sell once and kill the brand; this skill does not
ship them. Honest scarcity/honest deadlines only, with the real reason stated.
