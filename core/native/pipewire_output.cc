#include "pipewire_output.h"
#include <spa/param/audio/format-utils.h>
#include <cerrno>
#include <mutex>
#include <system_error>

namespace mtai::avatar {
namespace {
void checked(int status,const char* action){if(status<0)throw std::system_error(-status,std::generic_category(),action);}
struct Lock {
  pw_thread_loop* loop;
  explicit Lock(pw_thread_loop* value):loop(value){pw_thread_loop_lock(loop);}
  ~Lock(){pw_thread_loop_unlock(loop);}
};
}
PipewireOutput::PipewireOutput(Target target,Layout layout,PcmCustody::Notify notify,void* data)
 :target_(std::move(target)),layout_(layout),output_channels_(layout_.channels==1?2u:layout_.channels),
  upsample_factor_(layout_.sample_rate==24000?2u:1u),output_rate_(layout_.sample_rate*upsample_factor_),
  notify_(notify),notify_data_(data),callbacks_(callbacks()) {
  validate_layout(layout_);if(!notify_)throw ProtocolError("output requires completion notification");
  // SPA raw audio representation, not a new media ceiling.
  if(output_channels_>SPA_AUDIO_MAX_CHANNELS)throw ProtocolError("unsupported SPA channel representation");
}
PipewireOutput::~PipewireOutput(){if(!closed_ && (loop_ || custody_ || stream_))std::terminate();}
pw_stream_events PipewireOutput::callbacks(){
  pw_stream_events value{};value.version=PW_VERSION_STREAM_EVENTS;value.state_changed=state;
  value.param_changed=format;value.add_buffer=added;value.remove_buffer=removed;
  value.process=processing;value.drained=drained;return value;
}
void PipewireOutput::check(){if(cancelled_)throw ProtocolError("avatar output cancelled");int error=error_.load();if(error)checked(error,"PipeWire output failed");}
void PipewireOutput::request_cancel(){
  cancelled_=true;
  std::lock_guard<std::mutex> lifetime(loop_lifetime_);
  if(loop_){Lock lock(loop_);signal();}
}
void PipewireOutput::signal() noexcept {if(loop_)pw_thread_loop_signal(loop_,false);}
void PipewireOutput::failure(int error) noexcept {error_=error;signal();if(completion_event_)completed(this);}
void PipewireOutput::open(){
  if(loop_ || closed_)throw ProtocolError("output already opened or retired");
  static std::once_flag initialized;std::call_once(initialized,[]{pw_init(nullptr,nullptr);});
  check();
  {std::lock_guard<std::mutex> lifetime(loop_lifetime_);loop_=pw_thread_loop_new("mtai-avatar-output",nullptr);}
  if(!loop_)throw std::bad_alloc();
  auto* main=pw_thread_loop_get_loop(loop_);
  completion_event_=pw_loop_add_event(main,event,this);if(!completion_event_)throw std::runtime_error("PipeWire completion event failed");
  custody_=std::make_unique<PcmCustody>(target_,layout_.channels,[this](auto command,void* data){barrier(command,data);},completed,this);
  stream_=pw_stream_new_simple(main,"mtai-avatar-output",pw_properties_new(
    PW_KEY_CONFIG_NAME,"client-rt.conf",
    PW_KEY_NODE_LATENCY,"256/48000",
    PW_KEY_MEDIA_TYPE,"Audio",PW_KEY_MEDIA_CATEGORY,"Playback",PW_KEY_MEDIA_ROLE,"Communication",nullptr),&callbacks_,this);
  if(!stream_)throw std::runtime_error("PipeWire output allocation failed");
  checked(pw_thread_loop_start(loop_),"start PipeWire output loop");started_=true;
  Lock lock(loop_);
  uint8_t storage[1024];spa_pod_builder builder{};spa_pod_builder_init(&builder,storage,sizeof(storage));
  spa_audio_info_raw info{};info.format=SPA_AUDIO_FORMAT_S16_LE;info.rate=output_rate_;
  info.channels=output_channels_;
  if(output_channels_==2){
    // Explicit FL/FR ensures PipeWire links stereo outputs (including
    // multi-channel stereo-headphone codecs) instead of routing unpositioned
    // mono onto a silent center channel.
    info.position[0]=SPA_AUDIO_CHANNEL_FL;
    info.position[1]=SPA_AUDIO_CHANNEL_FR;
  } else {
    info.flags=SPA_AUDIO_FLAG_UNPOSITIONED;
  }
  const spa_pod* parameters[]={spa_format_audio_raw_build(&builder,SPA_PARAM_EnumFormat,&info)};
  checked(pw_stream_connect(stream_,PW_DIRECTION_OUTPUT,PW_ID_ANY,
    pw_stream_flags(PW_STREAM_FLAG_AUTOCONNECT|PW_STREAM_FLAG_MAP_BUFFERS|PW_STREAM_FLAG_RT_PROCESS),parameters,1),"connect PipeWire output");
  connected_=true;
  while(true){check();if(format_ready_ && usable_buffers_ && (state_==PW_STREAM_STATE_PAUSED || state_==PW_STREAM_STATE_STREAMING))break;pw_thread_loop_wait(loop_);}
  opened_=true;
}
int PipewireOutput::invoked(spa_loop*,bool,uint32_t,const void* data,size_t,void*) noexcept {
  const auto& invocation=*static_cast<const Invocation*>(data);invocation.command(invocation.data);return 0;
}
void PipewireOutput::barrier(PcmCustody::Command command,void* data){
  if(!connected_){command(data);return;}
  Lock lock(loop_);
  auto* processing=stream_?pw_stream_get_data_loop(stream_):nullptr;
  if(!processing)throw ProtocolError("connected PipeWire stream lacks processing loop");
  Invocation invocation{command,data};
  checked(pw_loop_invoke(processing,invoked,0,&invocation,sizeof(invocation),true,nullptr),"PipeWire RT barrier");
}
void PipewireOutput::completed(void* data) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);
  int status=pw_loop_signal_event(pw_thread_loop_get_loop(self.loop_),self.completion_event_);
  if(status<0)self.error_=status;
}
void PipewireOutput::event(void* data,uint64_t) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);self.signal();self.notify_(self.notify_data_);
}
void PipewireOutput::state(void* data,pw_stream_state,pw_stream_state value,const char*) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);self.state_=value;self.streaming_=(value==PW_STREAM_STATE_STREAMING);
  if(value==PW_STREAM_STATE_ERROR || (value==PW_STREAM_STATE_UNCONNECTED && self.connected_))self.failure(-EIO);
  self.signal();
}
void PipewireOutput::format(void* data,uint32_t id,const spa_pod* value) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);if(id!=SPA_PARAM_Format)return;
  if(!value){self.format_ready_=false;self.signal();return;}
  spa_audio_info_raw info{};uint32_t type=0,subtype=0;
  bool parsed=spa_format_parse(value,&type,&subtype)>=0 && type==SPA_MEDIA_TYPE_audio && subtype==SPA_MEDIA_SUBTYPE_raw
      && spa_format_audio_raw_parse(value,&info)>=0 && info.format==SPA_AUDIO_FORMAT_S16_LE
      && info.rate==self.output_rate_ && info.channels==self.output_channels_;
  bool positions_ok=self.output_channels_!=2
      || (!(info.flags & SPA_AUDIO_FLAG_UNPOSITIONED)
          && info.position[0]==SPA_AUDIO_CHANNEL_FL && info.position[1]==SPA_AUDIO_CHANNEL_FR);
  if(!parsed || !positions_ok)self.failure(-EINVAL);
  else self.format_ready_=true;
  self.signal();
}
void PipewireOutput::accept_buffer(pw_buffer* buffer){
  auto* spa=buffer->buffer;bool usable=spa && spa->n_datas==1 && spa->datas[0].data && spa->datas[0].chunk
    && spa->datas[0].maxsize>=size_t(output_channels_)*2*upsample_factor_;
  auto* info=new BufferInfo{usable};buffer->user_data=info;
  if(usable)++usable_buffers_;else failure(-EINVAL);
  signal();
}
void PipewireOutput::added(void* data,pw_buffer* buffer) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);
  try{self.accept_buffer(buffer);}catch(...){self.failure(-ENOMEM);}
}
void PipewireOutput::removed(void* data,pw_buffer* buffer) noexcept {
  auto& self=*static_cast<PipewireOutput*>(data);auto* info=static_cast<BufferInfo*>(buffer->user_data);
  if(info){if(info->usable)--self.usable_buffers_;delete info;buffer->user_data=nullptr;}self.signal();
}
void PipewireOutput::processing(void* data) noexcept {static_cast<PipewireOutput*>(data)->process();}
void PipewireOutput::process() noexcept {
  if (pull_drain_started_) return;
  pw_time timing{};
  bool timed = false;
  if (!spans_.empty()) {
    timed = pw_stream_get_time_n(stream_, &timing, sizeof(timing)) >= 0 && timing.now > 0 &&
            timing.rate.num && timing.rate.denom && timing.delay >= 0 && streaming_.load();
    timespec stamp{};
    clock_gettime(CLOCK_MONOTONIC, &stamp);
    const uint64_t now = uint64_t(stamp.tv_sec) * 1000000000 + stamp.tv_nsec;
    observe_position(timing, now, timed);
  }
  auto* buffer=pw_stream_dequeue_buffer(stream_);if(!buffer)return;
  auto* info=static_cast<BufferInfo*>(buffer->user_data);
  const size_t output_stride=size_t(output_channels_)*2;
  const size_t input_stride=size_t(layout_.channels)*2;
  size_t bytes=0;
  size_t in_frames=0;
  if(info && info->usable){
    auto& plane=buffer->buffer->datas[0];
    const size_t max_out_frames=plane.maxsize/output_stride;
    const size_t max_in_frames=max_out_frames/upsample_factor_;
    const uint64_t req_in=(buffer->requested && upsample_factor_>1)
        ? (buffer->requested+upsample_factor_-1)/upsample_factor_
        : buffer->requested;
    const size_t in_bytes=custody_->process(static_cast<uint8_t*>(plane.data),max_in_frames*input_stride,req_in);
    in_frames=in_bytes/input_stride;
    // The adapter can still be consuming the last short buffer after handoff.
    // Drain at the first subsequent demand with no remaining timeline samples.
    if (in_frames == 0 && drain_on_pull_.load(std::memory_order_acquire)) {
      pull_drain_started_ = true;
      const int status = pw_stream_flush(stream_, true);
      if (status < 0) { error_ = status; completed(this); }
      return;
    }
    if(in_frames>0){
      auto* samples=static_cast<int16_t*>(plane.data);
      if(upsample_factor_==2){
        if(layout_.channels==1 && output_channels_==2){
          const int16_t last_sample=samples[in_frames-1];
          for(size_t i=in_frames;i-->0;){
            const int16_t cur=samples[i];
            const int16_t prv=i>0?samples[i-1]:(has_prev_sample_?prev_samples_[0]:cur);
            const int16_t mid=static_cast<int16_t>((int32_t(prv)+int32_t(cur))>>1);
            samples[i*4]=mid;samples[i*4+1]=mid;
            samples[i*4+2]=cur;samples[i*4+3]=cur;
          }
          prev_samples_[0]=last_sample;
          has_prev_sample_=true;
        } else {
          const size_t ch=output_channels_;
          int16_t next_prev[SPA_AUDIO_MAX_CHANNELS];
          for(size_t c=0;c<ch;++c)next_prev[c]=samples[(in_frames-1)*ch+c];
          for(size_t i=in_frames;i-->0;){
            for(size_t c=ch;c-->0;){
              const int16_t cur=samples[i*ch+c];
              const int16_t prv=i>0?samples[(i-1)*ch+c]:(has_prev_sample_?prev_samples_[c]:cur);
              const int16_t mid=static_cast<int16_t>((int32_t(prv)+int32_t(cur))>>1);
              samples[(i*2+1)*ch+c]=cur;
              samples[(i*2)*ch+c]=mid;
            }
          }
          for(size_t c=0;c<ch;++c)prev_samples_[c]=next_prev[c];
          has_prev_sample_=true;
        }
      } else if(layout_.channels==1 && output_channels_==2){
        auto* out=static_cast<uint8_t*>(plane.data);
        for(size_t i=in_frames;i-->0;){
          const uint8_t lo=out[i*2],hi=out[i*2+1];
          out[i*4]=lo;out[i*4+1]=hi;out[i*4+2]=lo;out[i*4+3]=hi;
        }
      }
      bytes=in_frames*upsample_factor_*output_stride;
    }
    plane.chunk->flags = SPA_CHUNK_FLAG_NONE;
    plane.chunk->offset=0;plane.chunk->stride=uint32_t(output_stride);plane.chunk->size=uint32_t(bytes);
  }
  else {
    // Rejected storage must not carry a stale payload description downstream.
    if(buffer->buffer)for(uint32_t i=0;i<buffer->buffer->n_datas;++i)
      if(auto* chunk=buffer->buffer->datas[i].chunk){chunk->offset=0;chunk->size=0;}
    error_=-EINVAL;completed(this);
  }
  buffer->size=bytes/output_stride;
  const uint64_t count = in_frames;
  int status=pw_stream_queue_buffer(stream_,buffer);
  if(status<0){error_=status;completed(this);return;}
  if (!spans_.empty() && count) {
    auto span = timed ? output_span(timing, layout_.sample_rate, handed_samples_, count, output_rate_) : std::nullopt;
    handed_samples_ += count;
    if (span) {
      // Every descriptor represents at least one admitted sample. reserve_spans
      // has provided enough storage before these samples can reach this loop.
      spans_[(first_span_ + span_count_) % spans_.size()] = *span;
      ++span_count_;
    }
  }
}
void PipewireOutput::drained(void* data) noexcept {
  auto& self = *static_cast<PipewireOutput*>(data);
  timespec stamp{};
  if (self.pull_drain_started_ && clock_gettime(CLOCK_MONOTONIC, &stamp) == 0)
    self.drain_observed_ns_ = uint64_t(stamp.tv_sec) * 1000000000 + stamp.tv_nsec;
  self.drained_ = true;
  self.signal();
  self.notify_(self.notify_data_);
}
void PipewireOutput::submit(ResolvedFrame frame){if(!opened_ || ended_ || closed_)throw ProtocolError("output not accepting PCM");check();custody_->submit(std::move(frame));}
void PipewireOutput::reserve_spans(uint64_t end) {
  uint64_t played = 0;
  struct Snapshot {PipewireOutput* self; uint64_t* played;} snapshot{this, &played};
  barrier([](void* data) noexcept {
    auto& snapshot = *static_cast<Snapshot*>(data);
    *snapshot.played = snapshot.self->position_.sample_position;
  }, &snapshot);
  if (end < played) throw ProtocolError("audio ends before output position");
  const auto needed = end - played;
  if (needed <= spans_.size()) return;
  std::vector<OutputSpan> replacement(needed);
  struct Resize {PipewireOutput* self; std::vector<OutputSpan>& storage;} resize{this, replacement};
  barrier([](void* data) noexcept {
    auto& change = *static_cast<Resize*>(data);
    auto& self = *change.self;
    for (size_t i=0; i<self.span_count_; ++i)
      change.storage[i] = self.spans_[(self.first_span_+i)%self.spans_.size()];
    self.spans_.swap(change.storage);
    self.first_span_ = 0;
  }, &resize);
}
void PipewireOutput::observe_position(const pw_time&, uint64_t now, bool usable) noexcept {
  uint64_t played = position_.sample_position;
  if (usable) {
    while (span_count_) {
      const auto& span = spans_[first_span_];
      if (now < span.presentation_ns) break;
      played = std::max(played, span.played_at(now));
      if (played < span.sample_start + span.sample_count) break;
      first_span_ = (first_span_+1) % spans_.size();
      --span_count_;
    }
  }
  if (played != position_.sample_position || usable != position_.valid) {
    position_ = {played, now, usable};
    if (!position_changed_) { position_changed_ = true; completed(this); }
  }
}
std::optional<OutputPosition> PipewireOutput::take_position() {
  if (!timeline_audio_submitted_) return {};
  struct Snapshot {PipewireOutput* self; std::optional<OutputPosition> value;} snapshot{this, {}};
  barrier([](void* data) noexcept {
    auto& snapshot = *static_cast<Snapshot*>(data);
    if (snapshot.self->position_changed_) snapshot.value = snapshot.self->position_;
    snapshot.self->position_changed_ = false;
  }, &snapshot);
  return snapshot.value;
}
void PipewireOutput::submit(AudioRange audio) {
  if (!opened_ || ended_ || closed_) throw ProtocolError("output not accepting PCM");
  check();
  if (!audio.sample_count || audio.sample_count>UINT64_MAX-audio.sample_start) throw ProtocolError("invalid audio range");
  reserve_spans(audio.sample_start+audio.sample_count);
  custody_->submit(std::move(audio));
  timeline_audio_submitted_ = true;
}
std::vector<PcmCompletion> PipewireOutput::collect(){check();return custody_?custody_->collect():std::vector<PcmCompletion>{};}
void PipewireOutput::wait_paused(){while(true){check();if(state_==PW_STREAM_STATE_PAUSED)return;pw_thread_loop_wait(loop_);}}
void PipewireOutput::stop(const Target& target,const std::string& turn){
  if(!opened_ || closed_)throw ProtocolError("stop without live output");
  check();custody_->begin_stop(target,turn);
  if(custody_->whole_stream_flush_permitted()){
    Lock lock(loop_);checked(pw_stream_set_active(stream_,false),"pause output for scoped stop");wait_paused();
    // A cancelled-only stream reset replaces any pending whole-stream drain.
    // Protected/unknown handed PCM never enters this branch.
    drain_started_=false;drained_=false;
    checked(pw_stream_flush(stream_,false),"flush cancelled-only output");custody_->stream_reset_completed();
    has_prev_sample_=false;
    checked(pw_stream_set_active(stream_,true),"resume output after stop");
  }
  custody_->resume();
}
void PipewireOutput::begin_end(){
  if(!opened_ || closed_ || ended_)throw ProtocolError("invalid output EOS");
  check();ended_=true;custody_->end();
  if (timeline_audio_submitted_) {
    barrier([](void* data) noexcept {
      static_cast<PipewireOutput*>(data)->drain_on_pull_.store(true, std::memory_order_release);
    }, this);
  }
}
bool PipewireOutput::advance_drain(){
  if(!ended_ || closed_)throw ProtocolError("drain without output EOS");
  check();
  if (timeline_audio_submitted_) {
    Lock lock(loop_);
    check();
    if (!drain_observed_ns_) return false;
    barrier([](void* data) noexcept {
      auto& self = *static_cast<PipewireOutput*>(data);
      self.position_ = {self.handed_samples_, self.drain_observed_ns_, true};
      self.position_changed_ = true;
    }, this);
    return true;
  }
  if(!custody_->handoff_complete())return false;
  Lock lock(loop_);check();
  if(!drain_started_){
    drained_=false;drain_started_=true;
    checked(pw_stream_flush(stream_,true),"drain output");
  }
  check();return drained_;
}
void PipewireOutput::end_and_drain(){
  begin_end();
  Lock lock(loop_);
  while(!advance_drain())pw_thread_loop_wait(loop_);
}
void PipewireOutput::close(){
  if(closed_)return;
  ended_=true;
  if(custody_)custody_->close();
  if(loop_){
    {Lock lock(loop_);if(stream_){if(connected_)checked(pw_stream_disconnect(stream_),"disconnect output");connected_=false;pw_stream_destroy(stream_);stream_=nullptr;}
      if(completion_event_){pw_loop_destroy_source(pw_thread_loop_get_loop(loop_),completion_event_);completion_event_=nullptr;}}
    if(started_){pw_thread_loop_stop(loop_);started_=false;}
    {std::lock_guard<std::mutex> lifetime(loop_lifetime_);pw_thread_loop_destroy(loop_);loop_=nullptr;}
  }
  custody_.reset();closed_=true;
}
}  // namespace mtai::avatar
