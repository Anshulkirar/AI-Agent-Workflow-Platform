import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";
import { Logo } from "@/components/ui/Logo";

export const metadata = { title: "Reset password" };

// Outside the (auth) group on purpose: its layout redirects signed-in users away, which would lose the link.
export default function ResetPasswordPage() {
  return (
    <div className="flex min-h-screen flex-col px-4 py-6 sm:px-10">
      <header><Logo /></header>
      <main className="flex flex-1 items-center justify-center py-10">
        <div className="w-full max-w-[420px]">
          <ResetPasswordForm />
        </div>
      </main>
    </div>
  );
}
