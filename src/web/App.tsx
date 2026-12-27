/** Web shell: the customer chat (signed link, /c), the Ops console (/console, operators sign in at /console/operator-login) and the public home page. */
import { ChatPage } from "./chat/ChatPage";
import { ConsoleApp } from "./console/ConsoleApp";
import { LandingPage } from "./landing/LandingPage";

export function App() {
  const path = window.location.pathname;
  if (path === "/c" || path.startsWith("/c/")) return <ChatPage />;
  if (/^\/console\/operator-login\/?$/.test(path)) return <ConsoleApp operatorLogin />;
  if (path === "/console" || path.startsWith("/console/")) return <ConsoleApp />;
  return <LandingPage />;
}
