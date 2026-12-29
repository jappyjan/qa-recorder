export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "17.2"
  }
  public: {
    Tables: {
      app_owners: {
        Row: {
          email: string
        }
        ComputedFields: never
        Insert: {
          email: string
        }
        Update: {
          email?: string
        }
        Relationships: []
      }
      issue_exports: {
        Row: {
          attempted_at: string
          created_at: string
          destination: string
          destination_label: string
          error: string | null
          external_ref: string | null
          id: string
          issue_id: string
          status: string
          target: string
          url: string | null
        }
        ComputedFields: never
        Insert: {
          attempted_at?: string
          created_at?: string
          destination: string
          destination_label: string
          error?: string | null
          external_ref?: string | null
          id?: string
          issue_id: string
          status?: string
          target: string
          url?: string | null
        }
        Update: {
          attempted_at?: string
          created_at?: string
          destination?: string
          destination_label?: string
          error?: string | null
          external_ref?: string | null
          id?: string
          issue_id?: string
          status?: string
          target?: string
          url?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "issue_exports_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
        ]
      }
      issue_sightings: {
        Row: {
          at_ms: number
          created_at: string
          id: string
          issue_id: string
          note: string
          quote: string
          region: Json | null
          screenshot_path: string | null
          session_id: string
          source: string
        }
        ComputedFields: never
        Insert: {
          at_ms: number
          created_at?: string
          id?: string
          issue_id: string
          note?: string
          quote?: string
          region?: Json | null
          screenshot_path?: string | null
          session_id: string
          source: string
        }
        Update: {
          at_ms?: number
          created_at?: string
          id?: string
          issue_id?: string
          note?: string
          quote?: string
          region?: Json | null
          screenshot_path?: string | null
          session_id?: string
          source?: string
        }
        Relationships: [
          {
            foreignKeyName: "issue_sightings_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "issue_sightings_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      issues: {
        Row: {
          actual: string
          at_ms: number
          confidence: number | null
          created_at: string
          description: string
          expected: string
          id: string
          merged_into: string | null
          notes: string
          quote: string
          region: Json | null
          screenshot_path: string | null
          session_id: string
          severity: string
          source: string
          status: string
          steps: string
          title: string
          type: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          actual?: string
          at_ms?: number
          confidence?: number | null
          created_at?: string
          description?: string
          expected?: string
          id?: string
          merged_into?: string | null
          notes?: string
          quote?: string
          region?: Json | null
          screenshot_path?: string | null
          session_id: string
          severity?: string
          source?: string
          status?: string
          steps?: string
          title: string
          type?: string
          updated_at?: string
        }
        Update: {
          actual?: string
          at_ms?: number
          confidence?: number | null
          created_at?: string
          description?: string
          expected?: string
          id?: string
          merged_into?: string | null
          notes?: string
          quote?: string
          region?: Json | null
          screenshot_path?: string | null
          session_id?: string
          severity?: string
          source?: string
          status?: string
          steps?: string
          title?: string
          type?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "issues_merged_into_fkey"
            columns: ["merged_into"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "issues_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      markers: {
        Row: {
          at_ms: number
          created_at: string
          id: string
          note: string
          session_id: string
        }
        ComputedFields: never
        Insert: {
          at_ms: number
          created_at?: string
          id?: string
          note?: string
          session_id: string
        }
        Update: {
          at_ms?: number
          created_at?: string
          id?: string
          note?: string
          session_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "markers_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      media_files: {
        Row: {
          created_at: string
          duration_ms: number
          id: string
          kind: string
          label: string
          mime_type: string
          path: string
          session_id: string
          size_bytes: number
          track: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          duration_ms?: number
          id?: string
          kind: string
          label: string
          mime_type: string
          path: string
          session_id: string
          size_bytes: number
          track: string
        }
        Update: {
          created_at?: string
          duration_ms?: number
          id?: string
          kind?: string
          label?: string
          mime_type?: string
          path?: string
          session_id?: string
          size_bytes?: number
          track?: string
        }
        Relationships: [
          {
            foreignKeyName: "media_files_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      questions: {
        Row: {
          answer: string
          at_ms: number
          candidate: NonNullable<Json>
          created_at: string
          id: string
          issue_id: string | null
          question: string
          region: Json | null
          screenshot_path: string | null
          session_id: string
          status: string
        }
        ComputedFields: never
        Insert: {
          answer?: string
          at_ms?: number
          candidate: NonNullable<Json>
          created_at?: string
          id?: string
          issue_id?: string | null
          question: string
          region?: Json | null
          screenshot_path?: string | null
          session_id: string
          status?: string
        }
        Update: {
          answer?: string
          at_ms?: number
          candidate?: NonNullable<Json>
          created_at?: string
          id?: string
          issue_id?: string | null
          question?: string
          region?: Json | null
          screenshot_path?: string | null
          session_id?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "questions_issue_id_fkey"
            columns: ["issue_id"]
            isOneToOne: false
            referencedRelation: "issues"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "questions_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
      sessions: {
        Row: {
          ai_checks: number
          ai_cost_usd: number
          ai_input_tokens: number
          ai_output_tokens: number
          ai_speech_ms: number
          brief: string
          created_at: string
          duration_ms: number
          id: string
          language: string
          status: string
          summary: string | null
          surface: string | null
          title: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          ai_checks?: number
          ai_cost_usd?: number
          ai_input_tokens?: number
          ai_output_tokens?: number
          ai_speech_ms?: number
          brief?: string
          created_at?: string
          duration_ms?: number
          id?: string
          language?: string
          status?: string
          summary?: string | null
          surface?: string | null
          title: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          ai_checks?: number
          ai_cost_usd?: number
          ai_input_tokens?: number
          ai_output_tokens?: number
          ai_speech_ms?: number
          brief?: string
          created_at?: string
          duration_ms?: number
          id?: string
          language?: string
          status?: string
          summary?: string | null
          surface?: string | null
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      tracker_connections: {
        Row: {
          account: string
          created_at: string
          default_destination: string | null
          default_destination_label: string | null
          encrypted_key: string
          target: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          account: string
          created_at?: string
          default_destination?: string | null
          default_destination_label?: string | null
          encrypted_key: string
          target: string
          updated_at?: string
          user_id?: string
        }
        Update: {
          account?: string
          created_at?: string
          default_destination?: string | null
          default_destination_label?: string | null
          encrypted_key?: string
          target?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      transcript_segments: {
        Row: {
          created_at: string
          end_ms: number
          id: string
          session_id: string
          start_ms: number
          text: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          end_ms: number
          id?: string
          session_id: string
          start_ms: number
          text: string
        }
        Update: {
          created_at?: string
          end_ms?: number
          id?: string
          session_id?: string
          start_ms?: number
          text?: string
        }
        Relationships: [
          {
            foreignKeyName: "transcript_segments_session_id_fkey"
            columns: ["session_id"]
            isOneToOne: false
            referencedRelation: "sessions"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      add_session_usage: {
        Args: {
          p_checks: number
          p_cost: number
          p_input: number
          p_output: number
          p_session_id: string
          p_speech_ms: number
        }
        Returns: undefined
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
