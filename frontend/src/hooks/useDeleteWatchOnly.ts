import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";

/** Remove one watch-only account from a server's portfolio, then reload it. */
export function useDeleteWatchOnly(server: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteWatchOnlyAccount(server, id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    },
  });
}
