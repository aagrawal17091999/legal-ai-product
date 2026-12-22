/**
 * Standard renderings of recurring Indian court and police vocabulary, keyed by
 * target language. Given to the glossary step as preferences, not rules: a term
 * the document uses differently keeps its own meaning.
 *
 * Hindi police and court registers mix Hindi with Urdu-Persian terms that general
 * translation renders literally ("fard baramadgi" as "list of recovery" instead of
 * "recovery memo"). These are the ones that show up in case diaries, FIRs,
 * order sheets and depositions.
 */

const TO_ENGLISH = `
- प्रथम सूचना रिपोर्ट / एफ.आई.आर. → First Information Report (FIR)
- मु.अ.सं. / मुकदमा अपराध संख्या / अपराध क्रमांक → Crime No.
- थाना / थाना हाजा → Police Station / this Police Station
- केस डायरी / पर्चा → case diary / case diary entry (parcha)
- फर्द बरामदगी → recovery memo
- फर्द गिरफ्तारी / गिरफ्तारी मेमो → arrest memo
- नक्शा नज़री → site plan
- पंचनामा → panchnama (inquest/seizure memo, as the context says)
- बयान / बयान अंतर्गत धारा 161 → statement / statement under Section 161 CrPC
- मुलजिम / अभियुक्त → accused
- मुद्दई / वादी / परिवादी / शिकायतकर्ता → plaintiff / complainant (as the context says)
- मुद्दालेह / प्रतिवादी → defendant / respondent
- अपीलार्थी / अपीलकर्ता → appellant;  प्रत्यर्थी → respondent
- प्रार्थी / आवेदक → applicant;  अप्रार्थी / अनावेदक → non-applicant
- गवाह / साक्षी → witness;  अभियोजन साक्षी (अ.सा.) → prosecution witness (PW);  बचाव साक्षी (ब.सा.) → defence witness (DW)
- जमानत / अग्रिम जमानत → bail / anticipatory bail
- रिमांड / ट्रांजिट रिमांड → remand / transit remand
- आरोप पत्र / चालान → charge sheet
- अंतिम रिपोर्ट / खात्मा → final report (closure report)
- सम्मन / वारंट / इश्तहार / कुर्की → summons / warrant / proclamation / attachment
- तलब / तलबी → summoned / summons
- रपट / रोजनामचा आम (जी.डी.) → report entry / General Diary (GD)
- हस्ब ज़ाब्ता → as per rules (in accordance with procedure)
- हमराह → accompanied by
- बरामद → recovered;  ज़ब्त / जब्ती → seized / seizure
- मौका-ए-वारदात / घटनास्थल → place of occurrence
- आदेश पत्रक / आदेश पत्रिका → order sheet
- पेशकार / अहलमद → court reader (peshkar) / record keeper (ahalmad)
- भा.द.वि. / भादवि / आईपीसी → IPC (Indian Penal Code);  भा.न्या.सं. / बीएनएस → BNS (Bharatiya Nyaya Sanhita)
- दं.प्र.सं. / सीआरपीसी → CrPC;  भा.ना.सु.सं. / बीएनएसएस → BNSS;  भा.सा.अ. → Indian Evidence Act;  भा.सा.अ. 2023 / बीएसए → BSA
- धारा → Section;  उपधारा → sub-section;  अनुच्छेद → Article
- दिनांक / दि. → dated;  उपरोक्त / उक्त → the above / the said
- पुत्र / पुत्री / पत्नी (पु. / पु.श्री / पत्नी श्री) → son of / daughter of / wife of (S/o, D/o, W/o)
- निवासी / नि. → resident of (R/o)
- ह. / ह०/- → Sd/-
`;

const TO_HINDI = `
- First Information Report (FIR) → प्रथम सूचना रिपोर्ट (एफ.आई.आर.)
- appellant → अपीलार्थी;  respondent → प्रत्यर्थी;  petitioner → याचिकाकर्ता;  applicant → आवेदक
- accused → अभियुक्त;  complainant → परिवादी;  witness → साक्षी
- bail → जमानत;  anticipatory bail → अग्रिम जमानत;  charge sheet → आरोप पत्र
- acquitted → दोषमुक्त;  convicted → दोषसिद्ध;  discharged → उन्मोचित
- appeal dismissed / allowed → अपील खारिज / स्वीकार
- Section → धारा;  Article → अनुच्छेद;  IPC → भा.दं.सं.;  CrPC → दं.प्र.सं.
- learned counsel → विद्वान अधिवक्ता;  in default → व्यतिक्रम में
- order sheet → आदेश पत्रक;  Sd/- → ह./-
`;

export const BASE_GLOSSARY: Record<string, string> = {
  English: TO_ENGLISH.trim(),
  Hindi: TO_HINDI.trim(),
};
