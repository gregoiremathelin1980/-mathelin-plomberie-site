"use client";

import { useRef, useState } from "react";
import HCaptcha from "@hcaptcha/react-hcaptcha";
import { Phone, Send, MapPin } from "lucide-react";
import { useSettings, usePhoneRaw } from "@/contexts/SettingsContext";

const WEB3FORMS_ENDPOINT = "https://api.web3forms.com/submit";
/** Clé hCaptcha partagée fournie par Web3Forms pour le plan gratuit (docs.web3forms.com). */
const WEB3FORMS_HCAPTCHA_SITEKEY = "50b2fe65-b00b-4b9e-ad62-3ba471098be2";

const CONTACT_SUBJECTS = [
  { value: "devis", label: "Demande de devis" },
  { value: "info", label: "Question / information" },
  { value: "urgence", label: "Urgence plomberie" },
] as const;

interface ContactFormProps {
  /** Sur `/contact` : h1. Sur l’accueil (section) : h2 pour éviter un 2ᵉ h1. */
  headingLevel?: "h1" | "h2";
}

export default function ContactForm({ headingLevel = "h2" }: ContactFormProps) {
  const [subject, setSubject] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [commune, setCommune] = useState("");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [showSuccessPopup, setShowSuccessPopup] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [captchaToken, setCaptchaToken] = useState("");
  const captchaRef = useRef<HCaptcha>(null);
  // hCaptcha (~1,6 Mo de scripts) n'est monté qu'à la première interaction avec le
  // formulaire, pour ne pas ralentir le chargement des pages où personne n'écrit.
  const [captchaActive, setCaptchaActive] = useState(false);
  const activateCaptcha = () => setCaptchaActive(true);
  const settings = useSettings();
  const phoneRaw = usePhoneRaw();
  const accessKey = process.env.NEXT_PUBLIC_WEB3FORMS_ACCESS_KEY;

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!accessKey) {
      setError("Formulaire non configuré. Contactez le propriétaire du site.");
      return;
    }
    // Honeypot : champ invisible, rempli uniquement par les robots → on n'envoie rien.
    if (e.currentTarget.querySelector<HTMLInputElement>('input[name="botcheck"]')?.checked) {
      return;
    }
    // `required` laisse passer des champs ne contenant que des espaces.
    if (!name.trim() || !email.trim() || !phone.trim() || !message.trim()) {
      setError("Merci de remplir le nom, l'email, le téléphone et le message.");
      return;
    }
    if (!captchaToken) {
      // Filet de sécurité : si la case n'était pas encore affichée, on l'affiche.
      activateCaptcha();
      setError("Merci de cocher la case « Je suis un humain ».");
      return;
    }
    setError(null);
    setSending(true);
    try {
      const formData = new FormData();
      formData.set("access_key", accessKey);
      formData.set("subject", subject);
      formData.set("name", name.trim());
      formData.set("email", email.trim());
      formData.set("phone", phone.trim());
      if (commune.trim()) formData.set("commune", commune.trim());
      formData.set("message", message.trim());
      formData.set("h-captcha-response", captchaToken);
      const res = await fetch(WEB3FORMS_ENDPOINT, {
        method: "POST",
        body: formData,
      });
      const data = (await res.json()) as { success: boolean; message?: string };
      if (data.success) {
        setSubject("");
        setName("");
        setEmail("");
        setPhone("");
        setCommune("");
        setMessage("");
        setShowSuccessPopup(true);
      } else {
        setError(data.message ?? "L'envoi a échoué. Réessayez ou appelez-nous.");
      }
    } catch {
      setError("Erreur réseau. Réessayez ou appelez-nous.");
    } finally {
      // Un jeton hCaptcha ne sert qu'une fois.
      captchaRef.current?.resetCaptcha();
      setCaptchaToken("");
      setSending(false);
    }
  }

  return (
    <>
      {showSuccessPopup && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="success-title"
        >
          <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
            <p id="success-title" className="text-center text-lg font-semibold text-green-700">
              Message envoyé
            </p>
            <p className="mt-2 text-center text-sm text-gray-600">
              Nous vous recontacterons rapidement.
            </p>
            <button
              type="button"
              onClick={() => setShowSuccessPopup(false)}
              className="mt-6 w-full rounded-xl bg-primary py-3 font-semibold text-white transition hover:bg-primary-light"
            >
              OK
            </button>
          </div>
        </div>
      )}
      <section id="contact" className="px-4 py-16 sm:px-6">
      <div className="mx-auto max-w-4xl">
        <div className="mb-8">
          {headingLevel === "h1" ? (
            <h1 className="font-heading text-2xl font-bold text-primary sm:text-3xl">
              Contact
            </h1>
          ) : (
            <h2 className="font-heading text-2xl font-bold text-primary sm:text-3xl">
              Contact
            </h2>
          )}
          <p className="mt-2 text-gray-text">
            Une question ou besoin d&apos;un devis ? Contactez-nous.
          </p>
        </div>
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm sm:flex sm:gap-8 sm:p-8">
          <form
            method="post"
            className="flex-1 space-y-4"
            onSubmit={handleSubmit}
            onFocusCapture={activateCaptcha}
            onPointerDownCapture={activateCaptcha}
            onChangeCapture={activateCaptcha}
            data-form-type="contact"
          >
            <input
              type="checkbox"
              name="botcheck"
              className="hidden"
              style={{ display: "none" }}
              tabIndex={-1}
              autoComplete="off"
              aria-hidden="true"
            />
            <div>
              <label htmlFor="contact-subject" className="block text-sm font-medium text-gray-700">
                Objet de la demande
              </label>
              <select
                id="contact-subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                name="subject"
              >
                <option value="">Sélectionnez</option>
                {CONTACT_SUBJECTS.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="contact-name" className="block text-sm font-medium text-gray-700">
                Nom
              </label>
              <input
                id="contact-name"
                type="text"
                name="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                placeholder="Votre nom"
                required
              />
            </div>
            <div>
              <label htmlFor="contact-email" className="block text-sm font-medium text-gray-700">
                Email
              </label>
              <input
                id="contact-email"
                type="email"
                name="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                placeholder="votre@email.fr"
                required
              />
            </div>
            <div>
              <label htmlFor="contact-phone" className="block text-sm font-medium text-gray-700">
                Téléphone
              </label>
              <input
                id="contact-phone"
                type="tel"
                name="phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                placeholder="06 00 00 00 00"
                required
              />
            </div>
            <div>
              <label htmlFor="contact-commune" className="block text-sm font-medium text-gray-700">
                Commune de résidence
              </label>
              <input
                id="contact-commune"
                type="text"
                name="commune"
                value={commune}
                onChange={(e) => setCommune(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                placeholder="Votre commune"
              />
            </div>
            <div>
              <label htmlFor="contact-message" className="block text-sm font-medium text-gray-700">
                Message
              </label>
              <textarea
                id="contact-message"
                name="message"
                rows={4}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                className="mt-2 w-full rounded-xl border border-gray-300 px-4 py-3 focus:border-primary focus:ring-2 focus:ring-primary/20"
                placeholder="Décrivez votre besoin..."
                required
              />
            </div>
            {/* Hauteur réservée (case hCaptcha = 78 px) : pas de saut de mise en page. */}
            <div className="min-h-[78px]">
              {captchaActive && (
                <HCaptcha
                  ref={captchaRef}
                  sitekey={WEB3FORMS_HCAPTCHA_SITEKEY}
                  reCaptchaCompat={false}
                  languageOverride="fr"
                  onVerify={(token) => setCaptchaToken(token)}
                  onExpire={() => setCaptchaToken("")}
                />
              )}
            </div>
            {error && (
              <p className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-800" role="alert">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={sending}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3.5 font-semibold text-white transition hover:bg-primary-light disabled:opacity-60 sm:w-auto sm:px-8"
            >
              <Send className="h-4 w-4" />
              {sending ? "Envoi…" : "Envoyer"}
            </button>
          </form>
          <div className="mt-8 flex flex-col items-center justify-center rounded-xl bg-primary/5 p-6 sm:mt-0 sm:w-72">
            <MapPin className="mb-2 h-10 w-10 text-primary" />
            <p className="text-center text-sm font-medium text-gray-700">
              Ou appelez-nous directement
            </p>
            <a
              href={`tel:${phoneRaw}`}
              className="mt-4 flex items-center gap-2 rounded-xl bg-accent px-6 py-3.5 font-semibold text-white transition hover:bg-primary"
            >
              <Phone className="h-5 w-5" />
              {settings.phone}
            </a>
          </div>
        </div>
        <p className="mt-6 text-center text-sm font-medium text-primary">
          Maître Artisan Plombier Chauffagiste (BP Génie Climatique) à votre service depuis 2013.
        </p>
      </div>
    </section>
    </>
  );
}
