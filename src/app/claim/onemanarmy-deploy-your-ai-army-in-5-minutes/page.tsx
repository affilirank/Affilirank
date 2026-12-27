import Link from "next/link";
import { SITE_NAME } from "@/lib/constants";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Claim Your OneManArmy Bonus | " + SITE_NAME,
  description: "Claim your exclusive OneManArmy bonus after purchase.",
};

export default function ClaimOneManArmyBonus() {
  return (
    <main className="min-h-screen bg-[#070816] px-4 py-16 text-white">
      <div className="mx-auto max-w-2xl rounded-3xl border border-white/10 bg-white/[0.04] p-8 shadow-2xl">
        <p className="text-xs font-bold uppercase tracking-[0.25em] text-cyan-300">Bonus Claim</p>
        <h1 className="mt-3 font-display text-3xl font-extrabold">Claim Your OneManArmy Bonus</h1>
        <p className="mt-4 text-white/75 leading-relaxed">
          Thanks for picking up <strong>OneManArmy Commercial (FE, $47)</strong> through our link.
          To claim your bonus, forward your JVZoo receipt to our support email with the subject line
          <span className="font-semibold text-white"> “OneManArmy Bonus Claim”</span>.
        </p>
        <div className="mt-6 rounded-2xl border border-white/10 bg-black/20 p-5">
          <h2 className="text-sm font-bold uppercase tracking-wider text-white/60">Steps</h2>
          <ol className="mt-3 space-y-2 text-sm text-white/80 list-decimal list-inside">
            <li>Buy OneManArmy Commercial using our affiliate link.</li>
            <li>Find your JVZoo purchase receipt.</li>
            <li>Forward the receipt to <span className="font-semibold text-cyan-300">support@lifetimedealsbundle.com</span>.</li>
            <li>Use subject: <span className="font-semibold">OneManArmy Bonus Claim</span>.</li>
          </ol>
        </div>
        <p className="mt-6 text-sm text-white/55">
          Bonus delivery is manual. Please allow 24-48 hours after your receipt is verified.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a
            href="https://jvz9.com/c/3582897/436743/"
            target="_blank"
            rel="noopener noreferrer sponsored nofollow"
            className="rounded-2xl bg-gradient-to-r from-violet-600 via-purple-600 to-cyan-500 px-5 py-3 text-sm font-bold text-white"
          >
            Get OneManArmy ($47)
          </a>
          <Link href="/deals/onemanarmy-deploy-your-ai-army-in-5-minutes" className="rounded-2xl border border-white/15 px-5 py-3 text-sm font-semibold text-white/85 hover:bg-white/5">
            Back to deal
          </Link>
        </div>
        <p className="mt-8 text-[11px] text-white/35">
          Affiliate disclosure: we may earn a commission when you buy through links on this page, at no extra cost to you.
        </p>
      </div>
    </main>
  );
}
