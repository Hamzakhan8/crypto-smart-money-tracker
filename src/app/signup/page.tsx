import type { Metadata } from "next";
import { AuthForm } from "@/components/account/AuthForm";
import "../globals.css";

export const metadata: Metadata = { title: "Make an account" };

export default function Page() {
  return <AuthForm mode="signup" />;
}
