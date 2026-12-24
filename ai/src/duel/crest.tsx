import type { Seat } from "./mockServer.js";

// Two original team crests. The same silhouettes identify each seat at compact sizes.
export function Crest({ seat }: { seat: Seat }) {
  return <svg className="crest" viewBox="0 0 200 200" aria-hidden="true">
    <path fill="#161917" stroke="currentColor" strokeWidth="5"
      d="M100 10 180 36 172 119 150 155 100 191 50 155 28 119 20 36Z" />
    <path fill="currentColor" opacity=".26" d="M100 19 171 42 164 115 144 148 100 180 56 148 36 115 29 42Z"/>
    {seat === 1 ? <>
      <path fill="#151914" d="M12 42 90 44 126 57 155 86 176 94 190 121 157 145 154 128 134 122 103 162 43 144 66 124 13 111 44 93 7 74 50 73Z" />
      <path fill="currentColor" d="M32 50 96 53 125 67 151 94 121 89 99 77 109 93 29 80 75 78Z"/>
      <path fill="currentColor" d="M62 93 102 99 121 112 148 113 130 118 99 153 61 142 95 120 36 109Z"/>
      <path fill="#fff" d="M32 50 96 53 125 67 142 85 104 65 65 63ZM114 91 133 98 122 102Z"/>
      <path fill="#ffca63" d="M141 97 171 102 181 119 164 132 165 119 145 111 128 108Z"/>
      <path fill="#151914" d="M59 112 114 108 101 114ZM74 142 120 117 100 136Z"/>
    </> : <>
      <path fill="#12191f" d="M10 125 30 102 46 94 60 77 60 18 102 55 154 21 152 85 188 124 155 122 165 151 125 138 99 170 62 144 29 151Z"/>
      <path fill="currentColor" d="M68 38 96 67 112 64 145 36 137 85 168 114 142 109 151 134 124 125 96 158 63 135 33 142 20 126 40 109 52 103 65 84Z"/>
      <path fill="#151c21" d="M75 56 81 84 89 71ZM109 80 137 53 124 90 108 105 85 115 63 101ZM136 100 117 127 142 121 124 115Z"/>
      <path fill="#fff" d="M32 119 52 103 77 113 106 109 73 129 44 134ZM72 101 94 95 85 104ZM74 136 115 115 93 148Z"/>
      <path fill="#141b21" d="M18 126 41 117 38 131 29 135ZM53 135 96 117 67 138Z"/>
    </>}
  </svg>;
}
