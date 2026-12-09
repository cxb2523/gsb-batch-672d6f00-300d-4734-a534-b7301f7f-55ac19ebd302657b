;; Patched set_layer_visible (wasm function 692) from gds-lens 1.8.0 inline engine.
;; Produced with wabt 1.0.36: wasm2wat gds-lens-engine.wasm -> edit this function -> wat2wasm.
;; Extension: the datatype i32 argument carries (realDatatype & 0xffff) | (sourceFilter << 16)
;; where sourceFilter 0=all tags (original), 1=slot A (LayerBuffer.source==0), 2=slot B (source==1).
;; The visibility (third) argument stays a plain 0/1 bool (embind coerces it).
;; Added locals: 4=decoded visibility, 5=filter, 6=real datatype.

  (func (;692;) (type 3) (param i32 i32 i32)
    (local i64)
    (local i32)  ;; 4: decoded visibility (0/1)
    (local i32)  ;; 5: source filter 0=all, 1=slot A(source 0), 2=slot B(source 1)
    (local i32)  ;; 6: real datatype (low 16 bits of the datatype argument)
    local.get 2
    i32.const 1
    i32.and
    local.set 4
    local.get 1
    i32.const 16
    i32.shr_u
    i32.const 3
    i32.and
    local.set 5
    local.get 1
    i32.const 65535
    i32.and
    local.set 6
    i32.const 44728
    i32.const 44728
    i64.load
    i64.const 1
    i64.add
    i64.store
    local.get 0
    i64.extend_i32_u
    local.get 6
    i64.extend_i32_u
    i64.const 32
    i64.shl
    i64.or
    local.set 3
    i32.const 43836
    i32.load
    local.tee 1
    i32.const 43840
    i32.load
    local.tee 0
    i32.ne
    if  ;; label = @1
      loop  ;; label = @2
        local.get 3
        local.get 1
        i64.load offset=4 align=4
        i64.eq
        if  ;; label = @3
          local.get 5
          i32.eqz
          if  ;; no source filter: every entry with this tag
            local.get 1
            local.get 4
            i32.store8 offset=112
          else
            local.get 1
            i32.load offset=0 align=4
            local.get 5
            i32.const 1
            i32.sub
            i32.eq
            if  ;; only the filtered slot's LayerBuffer
              local.get 1
              local.get 4
              i32.store8 offset=112
            end
          end
        end
        local.get 1
        i32.const 132
        i32.add
        local.tee 1
        local.get 0
        i32.ne
        br_if 0 (;@2;)
      end
    end
    local.get 5
    i32.eqz
    if  ;; tag-keyed descriptor follows the ordinary (unfiltered) call only
      local.get 3
      call 112
      local.tee 0
      if  ;; label = @1
        local.get 0
        local.get 4
        i32.store8 offset=74
      end
    end
    i32.const 44200
    i32.const 0
    i32.store8
    block  ;; label = @1
      i32.const 44120
      i32.load8_u
      i32.eqz
      br_if 0 (;@1;)
      i32.const 44388
      i32.load8_u
      i32.const 1
      i32.and
      br_if 0 (;@1;)
      i32.const 44388
      i32.const 1
      i32.store8
      i32.const 44384
      i32.const 5
      i32.const 0
      call 10
      i32.store
    end)
