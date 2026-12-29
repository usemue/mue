// The account page: profile, address, loyalty points and the wishlist.
import { flag } from "../../flags";
import { firstName, formatAddress, formatDate, formatMoney } from "../../format";
import { pointsToNextReward, rewardProgress, rewardsAvailable } from "../../loyalty";
import type { AppState } from "../../state";
import { tierLabel } from "../../users";
import { wishEntries } from "../../wishlist";
import { actionButton, errors, escapeHtml, input, link, list } from "../html";

function wishlistBlock(state: AppState): string {
  const entries = wishEntries(state.wishlist);
  return `<section class="wishlist"><h3>Saved for later</h3>${list(
    entries,
    ({ item, product }) =>
      `${link(`#/product/${product.sku}`, product.name)} ${formatMoney(product.price)} <span class="muted">saved ${formatDate(item.addedAt)}</span> ${actionButton("move-to-cart", "Move to cart", { sku: item.sku })} ${actionButton("unwish", "Remove", { sku: item.sku }, { kind: "link" })}`,
    "Nothing saved yet.",
  )}</section>`;
}

function loyaltyBlock(points: number): string {
  if (!flag("loyaltyPoints")) return "";
  const rewards = rewardsAvailable(points);
  return `<section class="loyalty"><h3>Points</h3><p>${points} points · ${rewards > 0 ? `${rewards} reward${rewards === 1 ? "" : "s"} ready` : `${pointsToNextReward(points)} to your next reward`}</p><progress max="100" value="${rewardProgress(points)}"></progress></section>`;
}

export function renderAccount(state: AppState): string {
  const user = state.user;
  if (!user) return `<section><p>${link("#/signin", "Sign in")} to see your account.</p></section>`;
  const address = user.address ? escapeHtml(formatAddress(user.address)) : `<span class="muted">No address on file.</span>`;
  return `<section class="account">
  <h2>Hi, ${escapeHtml(firstName(user.name))}</h2>
  <p class="muted">${escapeHtml(tierLabel(user))}</p>
  ${errors(state.formErrors)}
  <div class="profile" data-submit="save-profile">
    ${input("name", user.name, { label: "Name" })}
    ${input("email", user.email, { label: "Email", type: "email" })}
    ${actionButton("save-profile", "Save", {}, { kind: "primary" })}
  </div>
  <h3>Shipping address</h3>
  <p>${address}</p>
  ${loyaltyBlock(user.points)}
  ${wishlistBlock(state)}
  ${actionButton("sign-out", "Sign out", {}, { kind: "link" })}
</section>`;
}
