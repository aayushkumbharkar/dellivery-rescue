/** Web shell: the customer chat (signed link, /c), the Ops console (/console) and the public home page. */
import { ChatPage } from "./chat/ChatPage";
import { ConsoleApp } from "./console/ConsoleApp";
import { LandingPage } from "./landing/LandingPage";

export function App() {
  const path = window.location.pathname;
  if (path === "/c" || path.startsWith("/c/")) return <ChatPage />;
  if (path === "/console" || path.startsWith("/console/")) return <ConsoleApp />;
  return <LandingPage />;
}
