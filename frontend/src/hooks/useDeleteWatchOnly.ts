import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";

/** Remove one watch-only account, then reload the portfolio and the Settings list. */
export function useDeleteWatchOnly(server: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteWatchOnlyAccount(server, id),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["portfolio"] }),
        queryClient.invalidateQueries({ queryKey: ["watch-only", server] }),
      ]);
    },
  });
}
