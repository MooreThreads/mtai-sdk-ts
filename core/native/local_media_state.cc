#include "local_media_state.h"
#include <limits>
#include <sys/stat.h>
#include <unistd.h>
#include <cerrno>
#include <system_error>

namespace mtai::avatar {
namespace {
void require(bool ok,const char* message){if(!ok)throw ProtocolError(message);}
constexpr uint64_t maximum=std::numeric_limits<uint64_t>::max();
}
void validate_layout(const Layout& p) {
  require(p.allocation && p.width && p.height && p.sample_rate && p.channels && p.sample_format==1
          && p.fourcc==0x34324241 && p.color_space==1 && (p.row_origin==1||p.row_origin==2),"unsupported media layout");
  uint64_t row=uint64_t(p.width)*4;
  require(p.stride>=row && p.offset<=p.extent && row<=p.extent-p.offset,"image does not fit allocation");
  require(uint64_t(p.height-1)<=(p.extent-p.offset-row)/p.stride,"image does not fit allocation");
}
void validate_layout_pair(const Layout& a,const Layout& b) {
  validate_layout(a);validate_layout(b);
  require(a.allocation!=b.allocation && a.width==b.width && a.height==b.height
    && a.fourcc==b.fourcc && a.row_origin==b.row_origin && a.color_space==b.color_space
    && a.sample_rate==b.sample_rate && a.channels==b.channels && a.sample_format==b.sample_format,
    "incompatible allocation pair");
}
void validate_allocation(const Layout& p,int descriptor) {
  validate_layout(p);struct stat info{};
  if(fstat(descriptor,&info))throw std::system_error(errno,std::generic_category(),"allocation fstat");
  // DMA-BUF exporters may expose size through SEEK_END rather than st_size.
  off_t extent=info.st_size;
  if(extent==0){extent=lseek(descriptor,0,SEEK_END);if(extent<0)throw std::system_error(errno,std::generic_category(),"allocation extent");}
  require(extent>=0 && uint64_t(extent)>=p.extent,"descriptor is smaller than allocation layout");
}
void OutputResolver::accept_audio(const AudioRange& audio) {
  require(attached(), "audio before attachment or after EOS");
  const auto stride = uint64_t(layouts_.at(canonical_).channels) * 2;
  require(audio.sample_start == samples_ && audio.sample_count > 0, "noncontiguous audio range");
  require(audio.sample_count <= maximum - samples_ && audio.sample_count <= maximum / stride &&
          audio.pcm.size() == audio.sample_count * stride, "invalid audio range");
  samples_ += audio.sample_count;
}
void OutputResolver::accept_picture(const Picture& picture) {
  require(attached() && layouts_.count(picture.allocation), "picture outside matching attachment");
  require(sequence_ < maximum && picture.sequence == sequence_ + 1, "noncontiguous picture sequence");
  require(picture.sample_position < samples_, "picture precedes committed audio");
  sequence_ = picture.sequence;
}
std::optional<ResolvedFrame> OutputResolver::accept(Record record,uint64_t received_ns) {
  if(!(record.target==target_))return {};
  require(!ended_,"attachment has ended");
  if(auto* p=std::get_if<Layout>(&record.payload)) {
    require(!attached_ && layouts_.size()<2 && !layouts_.count(p->allocation),"duplicate or extra layout");
    validate_layout(*p);
    if(layouts_.empty())canonical_=p->allocation;
    else validate_layout_pair(layouts_.begin()->second,*p);
    layouts_.emplace(p->allocation,*p);return {};
  }
  if(auto* p=std::get_if<Attached>(&record.payload)) {
    require(layouts_.size()==2 && !attached_ && p->allocation==canonical_,"unmatched attachment");attached_=true;return {};
  }
  if(auto* p=std::get_if<OutputState>(&record.payload)) {
    require(attached_,"state before attachment");
    require(p->effective_frame>sequence_ && p->effective_frame>last_state_
      && (last_state_? !p->snapshot : p->snapshot && p->effective_frame==1),"invalid effective output state");
    pending_.emplace(p->effective_frame,EffectiveState{std::move(p->turn),p->audio_active});last_state_=p->effective_frame;return {};
  }
  if(auto* p=std::get_if<Frame>(&record.payload)) {
    require(attached_ && layouts_.count(p->allocation),"frame before matching attachment");
    require(sequence_!=maximum && p->sequence==sequence_+1 && p->sample_start==samples_,"noncontiguous frame/sample identity");
    uint64_t bytes_per_frame=uint64_t(layouts_.at(p->allocation).channels)*2;
    require(p->sample_count<=maximum/bytes_per_frame && p->pcm.size()==p->sample_count*bytes_per_frame,"PCM format/count mismatch");
    require(p->sample_count<=maximum-samples_,"sample cursor representation overflow");
    auto found=pending_.find(p->sequence);
    auto effective=found==pending_.end()?state_:std::optional<EffectiveState>(found->second);
    require(effective.has_value(),"missing initial output state");
    auto phase=clock_.receive(p->sequence,received_ns);
    sequence_=p->sequence;samples_+=p->sample_count;state_=effective;
    if(found!=pending_.end())pending_.erase(found);
    return ResolvedFrame{target_,std::move(*p),*effective,phase};
  }
  if(auto* p=std::get_if<Eos>(&record.payload)) {
    require(attached_ && p->last_sequence==sequence_ && p->total_samples==samples_,"unmatched EOS");
    ended_=true;pending_.clear();return {};
  }
  if(std::holds_alternative<Detach>(record.payload)||std::holds_alternative<Failure>(record.payload)) {
    ended_=true;pending_.clear();return {};
  }
  throw ProtocolError("record requires native control owner");
}
}  // namespace mtai::avatar
