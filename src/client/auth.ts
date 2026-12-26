import { reportError } from "@/client/report-error";
import { authErrorReport } from "@/lib/error-report";
import { magicLinkClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

export const { signIn, signUp, signOut, useSession } = createAuthClient({
  plugins: [magicLinkClient()],
  fetchOptions: {
    onError: ({ error, request }) => {
      const { pathname } = new URL(request.url, window.location.origin);
      reportError(authErrorReport(pathname, error.status));
    },
  },
});
