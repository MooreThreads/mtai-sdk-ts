#include "../playback_clock.h"
#include <cassert>
#include <cstdint>
#include <limits>

using mtai::avatar::PlaybackClock;

template <typename Error, typename Operation>
void rejects(Operation operation) {
  bool rejected = false;
  try { operation(); } catch (const Error&) { rejected = true; }
  assert(rejected);
}

int main() {
  PlaybackClock clock;
  const auto first = clock.receive(1, 17);
  assert(first.deadline_ns == 17 && first.initial_origin_ns == 17);
  assert(first.origin_ns == 17 && first.revision == 0 && !first.reanchored);
  const auto early = clock.receive(2, 20);
  assert(early.deadline_ns == 40000017 && early.origin_ns == 17 && !early.reanchored);
  const auto exact = clock.receive(3, 80000017);
  assert(exact.deadline_ns == 80000017);
  // Recorded wake pattern: two overdue pictures, then one ready before 200 ms.
  const auto late = clock.receive(4, 170000017);
  assert(late.deadline_ns == 120000017);
  const auto still_late = clock.receive(5, 177000017);
  assert(still_late.deadline_ns == 160000017);
  const auto caught_up = clock.receive(6, 198000017);
  assert(caught_up.deadline_ns == 200000017);
  assert(caught_up.origin_ns == first.origin_ns && caught_up.revision == first.revision);

  PlaybackClock contiguous;
  rejects<std::invalid_argument>([&] { contiguous.receive(0, 1); });
  contiguous.receive(1, 7);
  rejects<std::invalid_argument>([&] { contiguous.receive(1, 8); });
  rejects<std::invalid_argument>([&] { contiguous.receive(3, 9); });
  assert(contiguous.receive(2, 40000007).revision == 0);

  PlaybackClock wide;
  const uint64_t beyond_number_precision = 9007199254740993ULL;
  assert(wide.receive(1, beyond_number_precision).deadline_ns == beyond_number_precision);
  assert(wide.receive(2, beyond_number_precision + 40000000).deadline_ns == beyond_number_precision + 40000000);
  PlaybackClock zero;
  assert(zero.receive(1, 0).deadline_ns == 0);
  assert(zero.receive(2, 40000000).initial_origin_ns == 0);
  PlaybackClock cross_signed_boundary;
  const uint64_t signed_max = std::numeric_limits<int64_t>::max();
  cross_signed_boundary.receive(1, signed_max);
  assert(cross_signed_boundary.receive(2, signed_max).deadline_ns == signed_max + PlaybackClock::period_ns);

  PlaybackClock overflow;
  const uint64_t max = std::numeric_limits<uint64_t>::max();
  overflow.receive(1, max - PlaybackClock::period_ns);
  assert(overflow.receive(2, max).deadline_ns == max);
  rejects<std::overflow_error>([&] { overflow.receive(3, max); });
  rejects<std::overflow_error>([&] { overflow.receive(3, max); });
}
