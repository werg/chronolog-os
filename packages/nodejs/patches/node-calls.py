# What each call from JavaScript into native code pays before the function begins.
# It opens a scope for the values that the function will hold, and a scope took a new block of 64 places: allocated, its two lists written place by place,
# put in order once more when the call was over, and given back. A block that has been emptied is in order already, so a thread keeps a few of them.
sub('napi/lib/src/napi_allocator.h',
('''    if (block == nullptr)
    {
      block = new (std::nothrow) block__{owner_};
''','''    if (block == nullptr && (block = spares().take()) != nullptr)
    {
      block->owner_ = owner_;
      first_free_.link(block->link_);
    }
    if (block == nullptr)
    {
      block = new (std::nothrow) block__{owner_};
'''),
('''    while (napi_intrinsic_link__ *block_link = first_used_.first())
    {
      block__ *block = block_link->template unsafe_get<&block__::link_>();
      block->link_.unlink();
      block->close();
      delete block;
    }

    while (napi_intrinsic_link__ *block_link = first_partial_.first())
    {
      block__ *block = block_link->template unsafe_get<&block__::link_>();
      block->link_.unlink();
      block->close();
      delete block;
    }

    while (napi_intrinsic_link__ *block_link = first_free_.first())
    {
      block__ *block = block_link->template unsafe_get<&block__::link_>();
      block->link_.unlink();
      block->close();
      delete block;
    }
''','''    for (napi_intrinsic_link__ *blocks : {&first_used_, &first_partial_, &first_free_})
      while (napi_intrinsic_link__ *block_link = blocks->first())
      {
        block__ *block = block_link->template unsafe_get<&block__::link_>();
        block->link_.unlink();
        block->close();
        spares().keep(block);
      }
'''),
('''        slot->destroy();
        link_free_slot(slot);
      }

      reset_free_list();
    }
''','''        slot->destroy();
        link_free_slot(slot);
      }
    }
'''),
('''    constexpr void reset_free_list()
    {
      while (this->first_free_slot_.first() != nullptr)
        this->first_free_slot_.first()->unlink();
      while (this->first_used_slot_.first() != nullptr)
        this->first_used_slot_.first()->unlink();

''','''    constexpr void reset_free_list()
    {
'''),
('''  static constexpr size_t slot_index(const block__ *block, const slot__ *slot)
''','''  // Emptied blocks of this thread, all their places free
  struct spares__
  {
    std::array<block__ *, 8> blocks_{};
    size_t count_ = 0;
    bool over_ = false;

    block__ *take() { return count_ == 0 ? nullptr : blocks_[--count_]; }
    void keep(block__ *block)
    {
      if (count_ < blocks_.size() && !over_)
        blocks_[count_++] = block;
      else
        delete block;
    }
    ~spares__()
    {
      over_ = true;
      while (count_ > 0)
        delete blocks_[--count_];
    }
  };
  static spares__ &spares()
  {
    static thread_local spares__ kept;
    return kept;
  }

  static constexpr size_t slot_index(const block__ *block, const slot__ *slot)
'''))
