import type { Metadata } from "next";
import { AccountSettings } from "@/components/account/AccountSettings";
import "../globals.css";

export const metadata: Metadata = { title: "Your account" };

export default function Page() {
  return <AccountSettings />;
}
