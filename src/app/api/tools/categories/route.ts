import {
  invalidFinanceToolRequest,
  resolveFinanceToolCaller,
  runFinanceToolRead,
} from "@/lib/tools/finance-tool-auth";
import { getCategories } from "@/queries/categories";

export async function GET(request: Request) {
  const resolved = await resolveFinanceToolCaller(request);
  if (!resolved.success) return resolved.response;

  if (new URL(request.url).searchParams.size > 0) {
    return invalidFinanceToolRequest("Query parameters are not supported");
  }

  return runFinanceToolRead(resolved.caller, async (householdId, tx) => {
    const groups = await getCategories(householdId, tx);
    return {
      groups: groups.map((group) => ({
        id: group.id,
        name: group.name,
        categories: group.categories.map((category) => ({
          id: category.id,
          name: category.name,
          isIncome: category.isIncome,
          isSystem: category.isSystem,
          includeTransferInSpending: category.includeTransferInSpending,
          includeTransferInCashFlow: category.includeTransferInCashFlow,
        })),
      })),
    };
  });
}
